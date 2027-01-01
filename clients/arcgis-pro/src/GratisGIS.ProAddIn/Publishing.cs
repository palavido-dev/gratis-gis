// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: written from the Pro SDK reference without Pro to compile in.
using System.Windows;
using System.Windows.Controls;
using System.Windows.Documents;
using System.Windows.Media;
using ArcGIS.Core.CIM;
using ArcGIS.Core.Data;
using ArcGIS.Core.Geometry;
using ArcGIS.Desktop.Core.Geoprocessing;
using ArcGIS.Desktop.Framework;
using ArcGIS.Desktop.Framework.Controls;
using ArcGIS.Desktop.Framework.Threading.Tasks;
using ArcGIS.Desktop.Mapping;
using GratisGIS.Client;
using GratisGIS.Client.Publish;
using ProButton = ArcGIS.Desktop.Framework.Contracts.Button;
using ProMessageBox = ArcGIS.Desktop.Framework.Dialogs.MessageBox;
using WpfButton = System.Windows.Controls.Button;

namespace GratisGIS.ProAddIn;

/// <summary>Export a Pro layer to GeoJSON (WGS84) in a temp folder. The portal does the rest.</summary>
internal static class LayerExport
{
    /// <summary>
    /// Call from the UI thread: ExecuteToolAsync does its own threading. By default the whole layer is
    /// exported, even when something is selected. Pass <paramref name="onlySelected"/> to send just the selection.
    /// </summary>
    public static async Task<string> ToGeoJsonAsync(FeatureLayer layer, bool onlySelected = false, Action<string>? warn = null)
    {
        // Pro's export tools honour a selection. With no selection, or when only the selection is wanted, use the layer as is.
        if (onlySelected || await SelectedCountAsync(layer) == 0) return await FeaturesToJsonAsync(layer);

        // A selection exists but the whole layer is wanted: set the selection aside, export the layer itself
        // (so joins, the definition query and field aliases all behave as on screen), then put the selection back.
        var saved = await QueuedTask.Run(() => { var ids = layer.GetSelection().GetObjectIDs().ToList(); layer.ClearSelection(); return ids; });
        try { return await FeaturesToJsonAsync(layer); }
        finally
        {
            try { await QueuedTask.Run(() => layer.Select(new QueryFilter { ObjectIDs = saved }, SelectionCombinationMethod.New)); }
            catch (Exception) { warn?.Invoke($"The selection on \"{layer.Name}\" could not be put back after the export. Select the features again if you still need them."); }
        }
    }

    private static async Task<string> FeaturesToJsonAsync(object input)
    {
        var path = Path.Combine(Path.GetTempPath(), $"gratisgis-{Guid.NewGuid():N}.geojson");
        var args = Geoprocessing.MakeValueArray(input, path, "NOT_FORMATTED", "NO_Z_VALUES", "NO_M_VALUES", "GEOJSON", "WGS84", "USE_FIELD_NAME");
        var result = await Geoprocessing.ExecuteToolAsync("conversion.FeaturesToJSON", args, null, null, null, GPExecuteToolFlags.None);
        if (result.IsFailed || !File.Exists(path))
            throw new PortalException("Pro could not export the layer: " + string.Join(" ", result.Messages.Select(m => m.Text)));
        return path;
    }

    /// <summary>The layer's definition query (its filter), or an empty string. It still limits what is published.</summary>
    public static Task<string> DefinitionQueryAsync(FeatureLayer layer) =>
        QueuedTask.Run(() => layer.DefinitionQuery ?? "");

    /// <summary>How many features are selected, so the dialog can say the export will be partial.</summary>
    public static Task<int> SelectedCountAsync(FeatureLayer layer) =>
        QueuedTask.Run(() => (int)layer.GetSelection().GetCount());

    /// <summary>
    /// What names this layer's data source (see <see cref="SourceKey"/>), or null. Only a layer that is the whole of an SDE or
    /// network-share file geodatabase feature class gets one. A layer with a definition query, hidden fields, a join, a
    /// query layer or any other source gets null on purpose: it is not the whole feature class, so it is never taken for
    /// a copy that was published earlier.
    /// </summary>
    public static Task<string?> SourceIdentityAsync(FeatureLayer layer) =>
        QueuedTask.Run(() =>
        {
            if (!string.IsNullOrWhiteSpace(layer.DefinitionQuery)) return null;
            // Hidden fields drop columns from the export, so the copy would not be the whole feature class.
            if (layer.GetFieldDescriptions().Any(f => !f.IsVisible)) return null;
            // A join or a query layer is a different data connection class, so this is null for them.
            if (MoveCheckReader.Source(layer.GetDataConnection()) is not { } src) return null;
            return SourceKey.Identity(src.Factory, src.Connection, src.Dataset);
        });

    /// <summary>
    /// The portal item and layer a Pro layer already points at, or null for a local layer.
    /// Pro stores a web feature layer as <c>URL=.../FeatureServer</c> plus the layer number as the dataset.
    /// </summary>
    public static Task<(string ItemId, int? LayerIndex)?> PortalSourceAsync(FeatureLayer layer, string portalUrl) =>
        QueuedTask.Run(() =>
        {
            var c = layer.GetDataConnection() as CIMStandardDataConnection;
            return FeatureServer.ParseConnection(portalUrl, c?.WorkspaceConnectionString, c?.Dataset);
        });
}

/// <summary>Portal layers that already hold one layer of the map, to choose between. <see cref="Default"/> is set only for the person's own single copy.</summary>
internal sealed record ReuseOffer(string LayerName, IReadOnlyList<SourceMatch> Options, SourceMatch? Default);

/// <param name="Reuse">For each offer, the portal layer chosen to use, or null to upload a new copy.</param>
/// <param name="Left">Positions (in the map's layer list) of layers the person unticked: they are not uploaded and are not in the portal map.</param>
internal sealed record PublishChoices(string Title, string Access, bool OnlySelected, IReadOnlyList<SourceMatch?> Reuse, IReadOnlySet<int> Left, IReadOnlyList<string> GroupIds);

/// <summary>
/// The publish window: title, who can see it, what to publish (when something is selected), progress.
/// <paramref name="warning"/> is a spot above the form for a notice such as "a similar layer already exists".
/// </summary>
internal static class PublishDialog
{
    public static Task RunAsync(string heading, string note, string defaultTitle, int selectedCount,
        Func<PublishChoices, IProgress<(double, string)>, CancellationToken, Task> publish, FrameworkElement? warning = null, IReadOnlyList<ReuseOffer>? offers = null,
        IReadOnlyList<(int PlanIndex, string Name)>? uploads = null, int portalLayers = 0, IReadOnlyList<GroupSummary>? groups = null, string? groupsNote = null, bool updating = false)
    {
        var win = new ProWindow { Title = heading.StartsWith("Publish map", StringComparison.Ordinal) ? "Publish map to GratisGIS" : "Publish layer to GratisGIS", Width = 440, SizeToContent = SizeToContent.Height, WindowStartupLocation = WindowStartupLocation.CenterOwner, Owner = FrameworkApplication.Current.MainWindow };
        win.Resources.MergedDictionaries.Add(Theme.Palette());
        win.Resources.MergedDictionaries.Add(new ResourceDictionary { Source = new Uri("/GratisGIS.ProAddIn;component/Views/GgStyles.xaml", UriKind.Relative) });
        Brush B(string key) => (Brush)win.FindResource("Gg." + key);
        win.Background = B("Bg");

        TextBlock Label(string text) => new() { Text = text, Foreground = B("Text2"), FontSize = 11, Margin = new Thickness(0, 10, 0, 3) };
        RadioButton Radio(string text, string group, bool on) => new() { Content = text, GroupName = group, IsChecked = on };

        var title = new TextBox { Text = defaultTitle };
        System.Windows.Automation.AutomationProperties.SetName(title, "Title of the portal item");
        var accessRadios = new[]
        {
            Radio("Private: only you and people you share with", "who", true),
            Radio("Your organization: everyone with a login in your organization", "who", false),
            Radio("Public: anyone on the internet", "who", false),
        };
        var wholeLayer = Radio(selectedCount > 0 ? "The whole layer" : "The whole layer", "what", true);
        var onlySelected = Radio($"Only the {selectedCount} selected feature(s)", "what", false);
        const string NewCopy = "Upload a new copy";
        var reuseBoxes = new List<ComboBox>();
        foreach (var offer in offers ?? Array.Empty<ReuseOffer>())
        {
            var box = new ComboBox { Margin = new Thickness(0, 2, 0, 0) };
            System.Windows.Automation.AutomationProperties.SetName(box, "Which copy to use");
            foreach (var m in offer.Options) box.Items.Add(m.Describe());
            box.Items.Add(NewCopy);
            // Reuse is picked for the person only when it is exactly their own single copy. Otherwise they choose.
            box.SelectedIndex = offer.Default is { } d ? offer.Options.ToList().IndexOf(d) : offer.Options.Count;
            reuseBoxes.Add(box);
        }
        // Layers that are only on this computer are listed and can be left out. Layers from the portal are only referenced, so they are not listed.
        var uploadBoxes = new List<(int PlanIndex, CheckBox Box)>();
        foreach (var (planIndex, name) in uploads ?? Array.Empty<(int, string)>())
        {
            // A TextBlock, not a string: a string content treats the first underscore as an access key and drops it from the name.
            var box = new CheckBox { Content = new TextBlock { Text = name, TextWrapping = TextWrapping.Wrap }, IsChecked = true, Margin = new Thickness(0, 2, 0, 0) };
            System.Windows.Automation.AutomationProperties.SetName(box, "Publish " + name);
            uploadBoxes.Add((planIndex, box));
        }
        // Groups the person belongs to. Ticking one shares the new item with it (and, for a map, the layers it uses), so the group sees it at once.
        var groupBoxes = new List<(GroupSummary Group, CheckBox Box)>();
        foreach (var g in groups ?? Array.Empty<GroupSummary>())
        {
            var box = new CheckBox { Content = new TextBlock { Text = g.Title, TextWrapping = TextWrapping.Wrap }, Margin = new Thickness(0, 2, 0, 0) };
            System.Windows.Automation.AutomationProperties.SetName(box, "Share with " + g.Title);
            groupBoxes.Add((g, box));
        }
        var bar = new ProgressBar { Minimum = 0, Maximum = 100, Margin = new Thickness(0, 12, 0, 4) };
        var msg = new TextBlock { TextWrapping = TextWrapping.Wrap, MinHeight = 18, Foreground = B("Text2") };
        var go = new WpfButton { Content = "Publish", Style = (Style)win.FindResource("Gg.PrimaryButton"), IsDefault = true, Margin = new Thickness(0, 0, 8, 0) };
        var cancel = new WpfButton { Content = "Cancel" };

        // Publish stays off until there is a title: an empty title would start an export that can only fail at the end.
        var working = false;
        void Refresh()
        {
            var has = title.Text.Trim().Length > 0;
            go.IsEnabled = has && !working;
            if (!working && !has) { msg.Foreground = B("Text2"); msg.Text = "Type a title to publish."; }
            else if (!working && msg.Text == "Type a title to publish.") msg.Text = "";
        }
        title.TextChanged += (_, _) => Refresh();

        var form = new StackPanel { Margin = new Thickness(16, 6, 16, 12) };
        form.Children.Add(new TextBlock { Text = heading, FontSize = 15, FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 4, 0, 4), TextWrapping = TextWrapping.Wrap });
        if (warning is not null) { warning.Margin = new Thickness(0, 6, 0, 0); form.Children.Add(warning); }
        if (note.Length > 0) form.Children.Add(new TextBlock { Text = note, TextWrapping = TextWrapping.Wrap, Foreground = B("Text2"), Margin = new Thickness(0, 6, 0, 0) });
        if (!updating)
        {
            form.Children.Add(Label("Title")); form.Children.Add(title);
            form.Children.Add(Label("Who can see it"));
            foreach (var r in accessRadios) form.Children.Add(r);
        }
        if (groupBoxes.Count > 0 && !updating)
        {
            form.Children.Add(Label("Also share with your groups"));
            foreach (var (_, box) in groupBoxes) form.Children.Add(box);
        }
        else if (!updating && groupsNote is { Length: > 0 }) form.Children.Add(new TextBlock { Text = groupsNote, TextWrapping = TextWrapping.Wrap, Foreground = B("Text2"), FontSize = 11, Margin = new Thickness(0, 6, 0, 0) });
        if (selectedCount > 0)
        {
            form.Children.Add(Label("What to publish"));
            wholeLayer.Content = "The whole layer";
            form.Children.Add(wholeLayer); form.Children.Add(onlySelected);
            form.Children.Add(new TextBlock
            {
                Text = "The whole layer keeps the portal copy complete, so it can be the one shared layer. A selection makes a partial layer.",
                TextWrapping = TextWrapping.Wrap, Foreground = B("Text2"), FontSize = 11, Margin = new Thickness(0, 4, 0, 0),
            });
        }
        if (offers is { Count: > 0 })
        {
            form.Children.Add(Label("Already on the portal"));
            form.Children.Add(new TextBlock
            {
                Text = "These layers were published before. Using one points the map at it and uploads nothing. A portal copy is as of the day it was published: later edits in the database are not in it. The database itself is never changed either way.",
                TextWrapping = TextWrapping.Wrap, Foreground = B("Text2"), FontSize = 11, Margin = new Thickness(0, 0, 0, 4),
            });
            for (var i = 0; i < offers.Count; i++)
            {
                form.Children.Add(new TextBlock { Text = offers[i].LayerName, FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 6, 0, 0) });
                form.Children.Add(reuseBoxes[i]);
            }
        }
        if (uploadBoxes.Count > 0)
        {
            form.Children.Add(Label("Layers only on this computer"));
            form.Children.Add(new TextBlock
            {
                Text = "These layers are not on the portal yet and will be uploaded. Each one keeps the name it has in the Contents pane. Untick a layer to leave it out of the map.",
                TextWrapping = TextWrapping.Wrap, Foreground = B("Text2"), FontSize = 11, Margin = new Thickness(0, 0, 0, 4),
            });
            foreach (var (_, box) in uploadBoxes) form.Children.Add(box);
        }
        form.Children.Add(bar); form.Children.Add(msg);

        var footer = new Border
        {
            Background = B("Bg2"), BorderBrush = B("Border"), BorderThickness = new Thickness(0, 1, 0, 0), Padding = new Thickness(16, 10, 16, 10),
            Child = new StackPanel { Orientation = System.Windows.Controls.Orientation.Horizontal, HorizontalAlignment = System.Windows.HorizontalAlignment.Right, Children = { go, cancel } },
        };
        var root = new StackPanel();
        TextElement.SetForeground(root, B("Text"));
        root.Children.Add(form); root.Children.Add(footer);
        win.Content = root;

        var cts = new CancellationTokenSource();
        var running = false;
        var closed = false;
        win.Closed += (_, _) => { closed = true; cts.Cancel(); };
        // Cancel stops the work when it is running; otherwise it just closes.
        cancel.Click += (_, _) => { if (running) { cts.Cancel(); cancel.IsEnabled = false; msg.Text = "Cancelling..."; } else win.Close(); };
        go.Click += async (_, _) =>
        {
            void Lock(bool on)
            {
                working = !on;
                go.IsEnabled = on && title.Text.Trim().Length > 0;
                title.IsEnabled = wholeLayer.IsEnabled = onlySelected.IsEnabled = on;
                foreach (var (_, box) in uploadBoxes) box.IsEnabled = on;
                foreach (var box in reuseBoxes) box.IsEnabled = on;
                foreach (var r in accessRadios) r.IsEnabled = on;
                foreach (var (_, box) in groupBoxes) box.IsEnabled = on;
            }
            var left = uploadBoxes.Where(u => u.Box.IsChecked != true).Select(u => u.PlanIndex).ToHashSet();
            if (left.Count == uploadBoxes.Count && portalLayers == 0 && uploadBoxes.Count > 0) { msg.Foreground = B("Text2"); msg.Text = "Tick at least one layer to publish."; return; }
            Lock(false);
            running = true;
            msg.Foreground = B("Text2");
            var progress = new Progress<(double Percent, string Message)>(p => { try { if (!closed) { bar.Value = p.Percent; msg.Text = p.Message; } } catch (Exception) { /* a closed window must never take Pro down: the UI thread has no one above it to catch */ } });
            var choice = new PublishChoices(title.Text.Trim(), new[] { "private", "org", "public" }[Array.FindIndex(accessRadios, r => r.IsChecked == true)], selectedCount > 0 && onlySelected.IsChecked == true,
                reuseBoxes.Select((box, i) => box.SelectedIndex >= 0 && box.SelectedIndex < offers![i].Options.Count ? offers[i].Options[box.SelectedIndex] : null).ToList(), left,
                groupBoxes.Where(b => b.Box.IsChecked == true).Select(b => b.Group.Id).ToList());
            try
            {
                await publish(choice, progress, cts.Token);
                if (!closed) win.Close();
            }
            catch (OperationCanceledException) { if (!closed) win.Close(); }
            catch (Exception ex)
            {
                running = false;
                if (closed) return;
                msg.Foreground = B("ErrBorder");
                msg.Text = ex is PortalException or NoLayersProbedException ? ex.Message : "Something went wrong: " + ex.Message;
                Lock(true); cancel.IsEnabled = true; Refresh();
            }
        };
        Refresh();
        win.ShowDialog();
        return Task.CompletedTask;
    }
}

internal static class PublishGroups
{
    /// <summary>The person's groups for the publish window. A failure gives no groups and a line that says why, never a guess.</summary>
    public static async Task<(IReadOnlyList<GroupSummary> Groups, string? Note)> LoadAsync(PortalClient client)
    {
        try { return (await new GroupsApi(client).MineAsync(), null); }
        catch (PortalException ex) { return (Array.Empty<GroupSummary>(), "Your groups could not be read, so the item is not shared with any: " + ex.Message); }
    }

    public static Dictionary<string, string> Names(IEnumerable<GroupSummary> groups) => groups.ToDictionary(g => g.Id, g => g.Title, StringComparer.OrdinalIgnoreCase);
}

internal sealed class PublishLayerButton : ProButton
{
    protected override async void OnClick()
    {
        try
        {
            var session = GratisModule.Current.Session;
            if (session.Client is null) { CatalogViewModel.Show(); ProMessageBox.Show("Sign in to your GratisGIS portal first, in the GratisGIS Catalog pane."); return; }
            var layer = MapView.Active?.GetSelectedLayers().OfType<FeatureLayer>().FirstOrDefault();
            if (layer is null) { ProMessageBox.Show("Select a feature layer in the Contents pane first."); return; }

            var selected = await LayerExport.SelectedCountAsync(layer);
            var filter = await LayerExport.DefinitionQueryAsync(layer);
            var note = filter.Length > 0
                ? $"This layer has a filter on it ({filter}), so only the features that match it are published, whichever option you choose."
                : "";
            // The same source may be on the portal already; say so, since a second copy drifts from the first.
            var identity = await LayerExport.SourceIdentityAsync(layer);
            var sources = new SourceApi(session.Client);
            var found = identity is null ? Array.Empty<SourceMatch>() : (await sources.FindAsync(identity)).ToArray();
            FrameworkElement? warning = found.Length == 0 ? null : new TextBlock
            {
                Text = "This layer is already on the portal: " + string.Join("; ", found.Take(3).Select(m => m.Describe())) +
                       ". Publishing again makes another copy that will not follow edits to those. To use an existing layer, cancel and add it from the catalog instead.",
                TextWrapping = TextWrapping.Wrap, FontWeight = FontWeights.SemiBold,
            };
            var (myGroups, groupsNote) = await PublishGroups.LoadAsync(session.Client);
            await PublishDialog.RunAsync($"Publish \"{layer.Name}\"", note, layer.Name, selected, async (choice, progress, ct) =>
            {
                progress.Report((2, "Exporting from Pro"));
                var restoreNotes = new List<string>();
                var file = await LayerExport.ToGeoJsonAsync(layer, choice.OnlySelected, restoreNotes.Add);
                try
                {
                    var outcome = await new PublishPipeline(session.Client!).PublishFileAsync(file, choice.Title, null, choice.Access, progress, null, ct);
                    // Only a whole-layer publish records its source, so a partial copy is never mistaken for the layer.
                    if (identity is not null && !choice.OnlySelected) await sources.TrySetAsync(outcome.ItemId, identity, ct);
                    var shared = await new SharingApi(session.Client!).ShareNewAsync(outcome.ItemId, false, choice.GroupIds, PublishGroups.Names(myGroups), ct);
                    progress.Report((100, "Published."));
                    ProMessageBox.Show($"\"{outcome.Title}\" is on the portal." + (shared.Count > 0 ? "\n\n" + string.Join("\n", shared) : "") + (restoreNotes.Count > 0 ? "\n\n" + string.Join("\n", restoreNotes) : ""), "GratisGIS");
                }
                finally { try { File.Delete(file); } catch (IOException) { } }
            }, warning, null, null, 0, myGroups, groupsNote);
        }
        catch (Exception ex) { ProMessageBox.Show("Could not publish: " + ex.Message, "GratisGIS"); }
    }
}

internal sealed class PublishMapButton : ProButton
{
    protected override async void OnClick()
    {
        try { await RunAsync(); }
        catch (Exception ex) { ProMessageBox.Show("Could not publish the map: " + ex.Message, "GratisGIS"); }
    }

    /// <summary>Updates a map that is already on the portal from the map open in Pro. Nothing about it is rebuilt: see <see cref="MapUpdate"/>.</summary>
    internal static async Task UpdateAsync(ItemSummary target)
    {
        try { await RunAsync(target); }
        catch (Exception ex) { ProMessageBox.Show("Could not update the map: " + ex.Message, "GratisGIS"); }
    }

    private static async Task RunAsync(ItemSummary? update = null)
    {
        var session = GratisModule.Current.Session;
        if (session.Client is null || session.PortalUrl is null) { CatalogViewModel.Show(); ProMessageBox.Show("Sign in to your GratisGIS portal first, in the GratisGIS Catalog pane."); return; }
        var portal = session.PortalUrl;
        var view = MapView.Active;
        if (view is null) { ProMessageBox.Show("Open a map first."); return; }

        // GetLayersAsFlattenedList is top of the Contents pane first, which is the portal's order too.
        var layers = await QueuedTask.Run(() => view.Map.GetLayersAsFlattenedList().OfType<FeatureLayer>().ToList());
        var plan = new List<(FeatureLayer Layer, (string ItemId, int? LayerIndex)? Source, string? Identity, IReadOnlyList<SourceMatch> Found)>();
        var sourcesApi = new SourceApi(session.Client);
        foreach (var l in layers)
        {
            var source = await LayerExport.PortalSourceAsync(l, portal);
            // A layer that is not from the portal may still be a feature class that was published before.
            plan.Add((l, source, source is null ? await LayerExport.SourceIdentityAsync(l) : null, Array.Empty<SourceMatch>()));
        }
        // One call for the whole map, with one 10 second limit, however many layers there are.
        var asked = plan.Select((p, i) => (p, i)).Where(x => x.p.Identity is not null).ToList();
        var answers = await sourcesApi.FindManyAsync(asked.Select(x => x.p.Identity!).ToList());
        for (var k = 0; k < asked.Count; k++)
        {
            var (p, i) = asked[k];
            plan[i] = (p.Layer, p.Source, p.Identity, answers[k]);
        }
        var offers = plan.Where(p => p.Found.Count > 0).Select(p => new ReuseOffer(p.Layer.Name, p.Found, SourceMatch.DefaultChoice(p.Found))).ToList();
        if (plan.Count == 0) { ProMessageBox.Show("This map has no feature layers to publish."); return; }
        var filtered = new List<string>();
        foreach (var (l, src, _, _) in plan) if (src is null && (await LayerExport.DefinitionQueryAsync(l)).Length > 0) filtered.Add(l.Name);
        var note = (filtered.Count > 0 ? $"{string.Join(", ", filtered)} {(filtered.Count == 1 ? "has a filter" : "have filters")} on {(filtered.Count == 1 ? "it" : "them")}, so only matching features are published. " : "");
        note = note.Trim();

        IReadOnlyList<GroupSummary> myGroups = Array.Empty<GroupSummary>();
        string? groupsNote = null;
        if (update is null) (myGroups, groupsNote) = await PublishGroups.LoadAsync(session.Client);
        if (update is not null)
            note = ($"This updates \"{update.Title}\" on the portal with the layers of this Pro map. Layers that are on both stay exactly as they are on the portal, including their styling, pop-ups and field marks. New layers are added at the top. Nothing is taken out, and what Pro cannot see is not touched. " + note).Trim();
        await PublishDialog.RunAsync(update is null ? $"Publish map \"{view.Map.Name}\"" : $"Update \"{update.Title}\"", note, update?.Title ?? view.Map.Name, 0, async (choice, progress, ct) =>
        {
            var (title, access) = (choice.Title, choice.Access);
            var api = new ItemsApi(session.Client!);
            MapUpdateApi.StoredMap? storedMap = null;
            if (update is not null)
            {
                // Everything that can stop an update is asked BEFORE anything is uploaded, so a stop leaves nothing behind.
                progress.Report((1, "Reading the map on the portal"));
                storedMap = await new MapUpdateApi(session.Client!).ReadAsync(update.Id, ct);
                var use = await new UsageApi(session.Client!).CollectionUseAsync(update.Id, ct);
                if (!use.Known) throw new PortalException("Data collections that use this map could not be checked" + (use.Why is { Length: > 0 } w ? " (" + w + ")" : "") + ", so nothing was changed.");
                if (use.Count > 0 && ProMessageBox.Show(
                        $"{use.Count} data collection{(use.Count == 1 ? "" : "s")} follow{(use.Count == 1 ? "s" : "")} this map: {string.Join(", ", use.Titles)}{(use.Count > use.Titles.Count ? " and more" : "")}.\n\nLayers already on the map keep their field marks. New layers are added without one. Update the map?",
                        "GratisGIS", MessageBoxButton.YesNo) != MessageBoxResult.Yes)
                    throw new OperationCanceledException();
                access = update.Access;
            }
            var pipeline = new PublishPipeline(session.Client!);
            // Layers that are already on the portal are never opened up to a group without asking. This is asked BEFORE anything is uploaded or
            // created, and the default answer is No. Layers uploaded in this same publish follow the map's groups.
            var shareExistingFor = new List<string>();
            if (choice.GroupIds.Count > 0)
            {
                var existing = new List<(string Id, string Title)>();
                var oi = 0;
                for (var i = 0; i < plan.Count; i++)
                {
                    var (pl, psrc, _, pfound) = plan[i];
                    if (choice.Left.Contains(i)) { if (pfound.Count > 0) oi++; continue; }
                    if (psrc is { } ps) existing.Add((ps.ItemId, pl.Name));
                    else if (pfound.Count > 0 && choice.Reuse[oi++] is { } pe) existing.Add((pe.Id, pl.Name));
                }
                existing = existing.DistinctBy(e => e.Id, StringComparer.OrdinalIgnoreCase).ToList();
                var groupNames = PublishGroups.Names(myGroups);
                foreach (var gid in choice.GroupIds)
                {
                    var gname = groupNames.TryGetValue(gid, out var gn) ? gn : "the group";
                    if (existing.Count == 0) break;
                    IReadOnlyList<UnreadableLayer> closed;
                    try { closed = await new SharingApi(session.Client!).ClosedToGroupAsync(existing, gid, ct); }
                    catch (PortalException ex) { throw new PortalException($"Could not check whether {gname} can open the layers already on the portal ({ex.Message}), so nothing was published."); }
                    if (closed.Count == 0) continue;
                    if (ProMessageBox.Show(SharingApi.ExistingLayerQuestion(gname, closed), "GratisGIS", MessageBoxButton.YesNo, MessageBoxImage.Question, MessageBoxResult.No) == MessageBoxResult.Yes)
                        shareExistingFor.Add(gid);
                }
            }
            var created = new List<string>(); // items this run made, removed again if it does not finish
            try
            {
                // The camera first: the scale limits in Pro become zoom levels at the map's latitude.
                var (lng, lat, zoom) = await QueuedTask.Run(() =>
                {
                    var cam = view.Camera;
                    var centre = GeometryEngine.Instance.Project(MapPointBuilderEx.CreateMapPoint(cam.X, cam.Y, cam.SpatialReference), SpatialReferences.WGS84) as MapPoint;
                    var latitude = centre?.Y ?? 0;
                    return (centre?.X ?? 0, latitude, MapBuilder.ZoomForScale(cam.Scale, latitude));
                });
                var mapLayers = new List<MapBuilder.MapLayer>();
                var reused = new List<string>(); // layers the map points at that were already on the portal
                var uploaded = new List<string>(); // layers that were not, and were uploaded as new layers for this map
                var styled = new List<(string Layer, GratisGIS.Client.Style.StyleTranslation Style)>();
                var done = 0;
                var notes = new List<string>();
                var offerIndex = 0;
                var kept = plan.Count - choice.Left.Count;
                for (var planIndex = 0; planIndex < plan.Count; planIndex++)
                {
                    var (layer, source, identity, found) = plan[planIndex];
                    ct.ThrowIfCancellationRequested();
                    // A layer the person unticked is not uploaded and not in the map. Its reuse choice still takes its place in the list.
                    if (choice.Left.Contains(planIndex)) { if (found.Count > 0) offerIndex++; continue; }
                    var (visible, opacity) = await QueuedTask.Run(() => (layer.IsVisible, 1.0 - layer.Transparency / 100.0));
                    string itemId, layerKey;
                    if (source is { } k)
                    {
                        var detail = await api.GetAsync(k.ItemId, ct);
                        var itemTitle = detail.TryGetProperty("title", out var tt) && tt.GetString() is { } ts ? ts : "";
                        // Pro's layer number is the portal's own number for the layer, not its place in the list.
                        var numbering = await LayerNumbering.FetchAsync(session.Client!, k.ItemId, itemTitle, ct);
                        layerKey = LayerNumbering.Resolve(numbering, k.LayerIndex, detail)
                            ?? throw new PortalException(LayerNumbering.NotFoundMessage(layer.Name, numbering));
                        itemId = k.ItemId;
                        reused.Add(layer.Name);
                    }
                    else if (found.Count > 0 && choice.Reuse[offerIndex++] is { } existing)
                    {
                        // Same feature class, already on the portal: point the map at it. Nothing is uploaded or changed in the source.
                        // Offered only when it holds exactly one layer, so that layer is the one.
                        var numbering = await LayerNumbering.FetchAsync(session.Client!, existing.Id, existing.Title, ct);
                        layerKey = LayerNumbering.Resolve(numbering, null, await api.GetAsync(existing.Id, ct))
                            ?? throw new PortalException(LayerNumbering.NotFoundMessage(existing.Title, numbering));
                        itemId = existing.Id;
                        notes.Add($"{layer.Name}: used the layer already on the portal ({existing.Describe()}). Edits in the database since then are not in it.");
                        reused.Add(layer.Name);
                    }
                    else
                    {
                        progress.Report((5 + 75.0 * done / Math.Max(1, kept), $"Publishing {layer.Name}"));
                        var file = await LayerExport.ToGeoJsonAsync(layer, false, notes.Add);
                        try
                        {
                            var o = await pipeline.PublishFileAsync(file, layer.Name, null, access, null, null, ct, created.Add);
                            itemId = o.ItemId; layerKey = o.LayerIds[0];
                            uploaded.Add(layer.Name);
                            // Recorded so the next map that holds this feature class finds it.
                            if (identity is not null) await sourcesApi.TrySetAsync(o.ItemId, identity, ct);
                        }
                        finally { try { File.Delete(file); } catch (IOException) { } }
                    }
                    // Symbols, labels, pop-up and scale limits come from the layer's definition. A failure here costs the styling, never the publish.
                    string? cim = null;
                    try { cim = await QueuedTask.Run(() => layer.GetDefinition()?.ToJson()); } catch (Exception) { /* reported below as unreadable */ }
                    var styling = GratisGIS.Client.Style.StyleReport.TranslateSafely(cim, lat);
                    styled.Add((layer.Name, styling));
                    mapLayers.Add(new MapBuilder.MapLayer(layer.Name, itemId, layerKey, visible, opacity, styling));
                    done++;
                }

                if (storedMap is not null)
                {
                    progress.Report((90, "Updating the map"));
                    var plan = MapUpdate.Plan(storedMap.Data, mapLayers, lng, lat, zoom);
                    await new MapUpdateApi(session.Client!).WriteAsync(storedMap.Id, plan.Data, storedMap.UpdatedAt, ct);
                    // The written map draws the uploaded layers now: from here a cancel or a failure must never delete them.
                    var madeForUpdate = created.ToList();
                    created.Clear();
                    // Layers uploaded for this update follow the map's current groups, so those groups see the updated map whole.
                    if (madeForUpdate.Count > 0)
                    {
                        try
                        {
                            var sharingApi = new SharingApi(session.Client!);
                            var me = (await new UsersApi(session.Client!).MeAsync(ct)).Id;
                            var now = await sharingApi.GetAsync(storedMap.Id, me, ct);
                            var live = now.Groups.Where(g => !g.Expired).Select(g => g.GroupId).ToList();
                            if (!now.GroupsKnown) notes.Add("Not done: the portal does not show how the map is shared, so the layers uploaded now are not shared with its groups: " + string.Join(", ", uploaded) + ". Use Sharing... on them.");
                            else if (live.Count > 0)
                            {
                                IReadOnlyDictionary<string, string> gnames;
                                try { gnames = PublishGroups.Names(await new GroupsApi(session.Client!).MineAsync(ct)); } catch (PortalException) { gnames = new Dictionary<string, string>(); }
                                var allShared = true;
                                foreach (var layerId in madeForUpdate)
                                {
                                    var r = await sharingApi.ApplyAsync(layerId, "", "", new ShareChange(live, Array.Empty<string>()), gnames, "view", ct);
                                    if (!r.AllDone) allShared = false;
                                    notes.AddRange(r.Failed.Select(f => $"Not done: {f.What}: {f.Why}"));
                                }
                                if (allShared) notes.Add($"New layers ({string.Join(", ", uploaded)}) were shared with the groups the map is shared with.");
                            }
                        }
                        catch (PortalException ex) { notes.Add("Not done: could not share the new layers with the map's groups: " + ex.Message + ". Use Sharing... on them."); }
                    }
                    notes.Insert(0, plan.Summary());
                    var left = MapUpdate.NotInPro(storedMap.Data, mapLayers);
                    if (left.Count > 0) notes.Add($"On the portal map but not in this Pro map, so left in place: {string.Join(", ", left.Take(8).Select(l => l.Title))}{(left.Count > 8 ? $" and {left.Count - 8} more" : "")}.");
                    notes.Add("Styling on the portal was kept for every layer that was already there. Restyling in Pro does not change it.");
                    progress.Report((100, "Updated."));
                    PublishReportWindow.Show($"\"{storedMap.Title}\" was updated on the portal.", storedMap.Title, styled, reused, notes, uploaded);
                    return;
                }
                progress.Report((90, "Creating the map"));
                var item = await api.CreateAsync("map", title, MapBuilder.Build(mapLayers, lng, lat, zoom), null, access, ct);
                // The map exists and draws these layers now: from here a cancel or a failure must never delete them.
                var madeHere = created.ToList();
                created.Clear();
                // The map exists now, so a refusal here is reported, never rolled back: the person can fix sharing from the catalog.
                var shared = await new SharingApi(session.Client!).ShareNewAsync(item.Id, true, choice.GroupIds, PublishGroups.Names(myGroups), ct, access, madeHere, shareExistingFor);
                notes.AddRange(shared);
                progress.Report((100, "Published."));
                PublishReportWindow.Show($"\"{item.Title}\" is on the portal.", item.Title, styled, reused, notes, uploaded);
            }
            catch
            {
                foreach (var id in created)
                    try { await api.DeleteAsync(id, CancellationToken.None); } catch (PortalException) { /* the portal trash keeps it */ }
                throw;
            }
        }, null, offers, plan.Select((p, i) => (p, i)).Where(x => x.p.Source is null).Select(x => (x.i, x.p.Layer.Name)).ToList(), plan.Count(p => p.Source is not null), myGroups, groupsNote, update is not null);
    }
}

/// <summary>
/// What a map publish tells the person: a short summary on top, the details in a scrolling area (a big map can have
/// many lines), and a button that saves the whole report as a text file.
/// </summary>
internal static class PublishReportWindow
{
    public static void Show(string headline, string mapTitle, IReadOnlyCollection<(string Layer, GratisGIS.Client.Style.StyleTranslation Style)> layers,
        IReadOnlyCollection<string> reused, IReadOnlyCollection<string> notes, IReadOnlyCollection<string>? uploaded = null)
    {
        var win = new ProWindow { Title = "Publish map report", Width = 560, Height = 440, MinHeight = 240, WindowStartupLocation = WindowStartupLocation.CenterOwner, Owner = FrameworkApplication.Current.MainWindow };
        win.Resources.MergedDictionaries.Add(Theme.Palette());
        win.Resources.MergedDictionaries.Add(new ResourceDictionary { Source = new Uri("/GratisGIS.ProAddIn;component/Views/GgStyles.xaml", UriKind.Relative) });
        win.Background = (Brush)win.FindResource("Gg.Bg");

        var summary = GratisGIS.Client.Style.StyleReport.Summarize(layers);
        var full = GratisGIS.Client.Style.StyleReport.FullReport(mapTitle, layers, reused, notes, uploaded);
        var top = new StackPanel { Margin = new Thickness(0, 0, 0, 8) };
        top.Children.Add(new TextBlock { Text = headline, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap });
        top.Children.Add(new TextBlock { Text = "Symbols, labels and pop-ups: " + summary.Headline, Foreground = (Brush)win.FindResource("Gg.Text2"), Margin = new Thickness(0, 4, 0, 0), TextWrapping = TextWrapping.Wrap });
        var reusedText = GratisGIS.Client.Style.StyleReport.ReusedNote(reused);
        if (reusedText.Length > 0)
            top.Children.Add(new TextBlock { Text = reusedText, Foreground = (Brush)win.FindResource("Gg.Text2"), Margin = new Thickness(0, 4, 0, 0), TextWrapping = TextWrapping.Wrap });
        var uploadedText = GratisGIS.Client.Style.StyleReport.UploadedNote(uploaded ?? Array.Empty<string>());
        if (uploadedText.Length > 0)
            top.Children.Add(new TextBlock { Text = uploadedText, Foreground = (Brush)win.FindResource("Gg.Text2"), Margin = new Thickness(0, 4, 0, 0), TextWrapping = TextWrapping.Wrap });

        var details = new TextBox
        {
            Text = full, IsReadOnly = true, TextWrapping = TextWrapping.Wrap, AcceptsReturn = true,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
        };
        System.Windows.Automation.AutomationProperties.SetName(details, "Publish report");
        var save = new WpfButton { Content = "Save report", Margin = new Thickness(0, 0, 8, 0) };
        save.Click += (_, _) =>
        {
            var dlg = new Microsoft.Win32.SaveFileDialog { FileName = "GratisGIS publish report.txt", Filter = "Text file (*.txt)|*.txt" };
            if (dlg.ShowDialog(win) == true)
            {
                try { File.WriteAllText(dlg.FileName, full); }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { ProMessageBox.Show("Could not save the report: " + ex.Message, "GratisGIS"); }
            }
        };
        var ok = new WpfButton { Content = "OK", IsDefault = true, IsCancel = true, Style = (Style)win.FindResource("Gg.PrimaryButton") };
        ok.Click += (_, _) => win.Close();
        var buttons = new StackPanel { Orientation = System.Windows.Controls.Orientation.Horizontal, HorizontalAlignment = System.Windows.HorizontalAlignment.Right, Margin = new Thickness(0, 10, 0, 0) };
        buttons.Children.Add(save);
        buttons.Children.Add(ok);

        var root = new DockPanel { Margin = new Thickness(16) };
        DockPanel.SetDock(top, Dock.Top);
        DockPanel.SetDock(buttons, Dock.Bottom);
        root.Children.Add(top);
        root.Children.Add(buttons);
        root.Children.Add(details);
        win.Content = root;
        win.Show();
    }
}
