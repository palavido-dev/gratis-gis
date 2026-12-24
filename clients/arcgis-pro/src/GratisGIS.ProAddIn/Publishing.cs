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
    /// The source tag (see <see cref="SourceKey"/>) for a layer whose data is an SDE or file geodatabase feature class,
    /// or null. A layer with a definition query, a join, a query layer or any other source gets null on purpose:
    /// it is not the whole feature class, so it is never taken for the copy already on the portal.
    /// </summary>
    public static Task<string?> SourceTagAsync(FeatureLayer layer, string portalUrl) =>
        QueuedTask.Run(() =>
        {
            if (!string.IsNullOrWhiteSpace(layer.DefinitionQuery)) return null;
            // Hidden fields drop columns from the export, so the copy would not be the whole feature class.
            if (layer.GetFieldDescriptions().Any(f => !f.IsVisible)) return null;
            // A join or a query layer is a different data connection class, so this is null for them.
            if (layer.GetDataConnection() is not CIMStandardDataConnection c) return null;
            var identity = SourceKey.Identity(c.WorkspaceFactory.ToString(), c.WorkspaceConnectionString, c.Dataset);
            return identity is null ? null : SourceKey.For(portalUrl, identity);
        });

    /// <summary>The newest portal layer the person can see for a source tag, or null. A lookup that fails is the same as none.</summary>
    public static async Task<ItemSummary?> FindOnPortalAsync(ItemsApi api, string? tag, CancellationToken ct)
    {
        if (tag is null) return null;
        try { return (await api.FindBySourceAsync(tag, ct)).FirstOrDefault(); }
        catch (PortalException) { return null; }
    }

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

internal sealed record PublishChoices(string Title, string Access, bool OnlySelected, bool ReuseExisting = false);

/// <summary>
/// The publish window: title, who can see it, what to publish (when something is selected), progress.
/// <paramref name="warning"/> is a spot above the form for a notice such as "a similar layer already exists".
/// </summary>
internal static class PublishDialog
{
    public static Task RunAsync(string heading, string note, string defaultTitle, int selectedCount,
        Func<PublishChoices, IProgress<(double, string)>, CancellationToken, Task> publish, FrameworkElement? warning = null, int reusable = 0)
    {
        var win = new ProWindow { Title = "GratisGIS", Width = 440, SizeToContent = SizeToContent.Height, WindowStartupLocation = WindowStartupLocation.CenterOwner, Owner = FrameworkApplication.Current.MainWindow };
        win.Resources.MergedDictionaries.Add(Theme.Palette());
        win.Resources.MergedDictionaries.Add(new ResourceDictionary { Source = new Uri("/GratisGIS.ProAddIn;component/Views/GgStyles.xaml", UriKind.Relative) });
        Brush B(string key) => (Brush)win.FindResource("Gg." + key);
        win.Background = B("Bg");

        TextBlock Label(string text) => new() { Text = text, Foreground = B("Text2"), FontSize = 11, Margin = new Thickness(0, 10, 0, 3) };
        RadioButton Radio(string text, string group, bool on) => new() { Content = text, GroupName = group, IsChecked = on };

        var title = new TextBox { Text = defaultTitle };
        var accessRadios = new[] { Radio("Only me", "who", true), Radio("My organization", "who", false), Radio("Everyone", "who", false) };
        var wholeLayer = Radio(selectedCount > 0 ? "The whole layer" : "The whole layer", "what", true);
        var onlySelected = Radio($"Only the {selectedCount} selected feature(s)", "what", false);
        var reuse = new CheckBox { Content = "Use the layers already on the portal (recommended)", IsChecked = true, Margin = new Thickness(0, 10, 0, 0) };
        var bar = new ProgressBar { Minimum = 0, Maximum = 100, Margin = new Thickness(0, 12, 0, 4) };
        var msg = new TextBlock { TextWrapping = TextWrapping.Wrap, MinHeight = 18, Foreground = B("Text2") };
        var go = new WpfButton { Content = "Publish", Style = (Style)win.FindResource("Gg.PrimaryButton"), IsDefault = true, Margin = new Thickness(0, 0, 8, 0) };
        var cancel = new WpfButton { Content = "Cancel" };

        var form = new StackPanel { Margin = new Thickness(16, 6, 16, 12) };
        form.Children.Add(new TextBlock { Text = heading, FontSize = 15, FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 4, 0, 4), TextWrapping = TextWrapping.Wrap });
        if (warning is not null) { warning.Margin = new Thickness(0, 6, 0, 0); form.Children.Add(warning); }
        if (note.Length > 0) form.Children.Add(new TextBlock { Text = note, TextWrapping = TextWrapping.Wrap, Foreground = B("Text2"), Margin = new Thickness(0, 6, 0, 0) });
        form.Children.Add(Label("Title")); form.Children.Add(title);
        form.Children.Add(Label("Who can see it"));
        foreach (var r in accessRadios) form.Children.Add(r);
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
        if (reusable > 0)
        {
            form.Children.Add(reuse);
            form.Children.Add(new TextBlock
            {
                Text = "Untick it to upload these layers again as new copies. The original data is never changed either way.",
                TextWrapping = TextWrapping.Wrap, Foreground = B("Text2"), FontSize = 11, Margin = new Thickness(0, 4, 0, 0),
            });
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
                go.IsEnabled = title.IsEnabled = wholeLayer.IsEnabled = onlySelected.IsEnabled = reuse.IsEnabled = on;
                foreach (var r in accessRadios) r.IsEnabled = on;
            }
            Lock(false);
            running = true;
            msg.Foreground = B("Text2");
            var progress = new Progress<(double Percent, string Message)>(p => { if (!closed) { bar.Value = p.Percent; msg.Text = p.Message; } });
            var choice = new PublishChoices(title.Text.Trim(), new[] { "private", "org", "public" }[Array.FindIndex(accessRadios, r => r.IsChecked == true)], selectedCount > 0 && onlySelected.IsChecked == true, reusable > 0 && reuse.IsChecked == true);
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
                Lock(true); cancel.IsEnabled = true;
            }
        };
        win.ShowDialog();
        return Task.CompletedTask;
    }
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
            var tag = session.PortalUrl is { } portalUrl ? await LayerExport.SourceTagAsync(layer, portalUrl) : null;
            var existing = await LayerExport.FindOnPortalAsync(new ItemsApi(session.Client), tag, CancellationToken.None);
            FrameworkElement? warning = existing is null ? null : new TextBlock
            {
                Text = $"This layer is already on the portal as \"{existing.Title}\"{(existing.OwnerName is { Length: > 0 } o ? $" ({o})" : "")}. Publishing again makes a second copy that will not follow edits to the first. " +
                       "To use the existing layer, cancel and add it from the catalog instead.",
                TextWrapping = TextWrapping.Wrap, FontWeight = FontWeights.SemiBold,
            };
            await PublishDialog.RunAsync($"Publish \"{layer.Name}\"", note, layer.Name, selected, async (choice, progress, ct) =>
            {
                progress.Report((2, "Exporting from Pro"));
                var restoreNotes = new List<string>();
                var file = await LayerExport.ToGeoJsonAsync(layer, choice.OnlySelected, restoreNotes.Add);
                try
                {
                    // Only a whole-layer publish is tagged with its source, so a partial copy is never mistaken for the layer.
                    var tags = tag is not null && !choice.OnlySelected ? new[] { tag } : null;
                    var outcome = await new PublishPipeline(session.Client!).PublishFileAsync(file, choice.Title, null, choice.Access, progress, null, ct, null, tags);
                    progress.Report((100, "Published."));
                    ProMessageBox.Show($"\"{outcome.Title}\" is on the portal." + (restoreNotes.Count > 0 ? "\n\n" + string.Join("\n", restoreNotes) : ""), "GratisGIS");
                }
                finally { try { File.Delete(file); } catch (IOException) { } }
            }, warning);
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

    private static async Task RunAsync()
    {
        var session = GratisModule.Current.Session;
        if (session.Client is null || session.PortalUrl is null) { CatalogViewModel.Show(); ProMessageBox.Show("Sign in to your GratisGIS portal first, in the GratisGIS Catalog pane."); return; }
        var portal = session.PortalUrl;
        var view = MapView.Active;
        if (view is null) { ProMessageBox.Show("Open a map first."); return; }

        // GetLayersAsFlattenedList is top of the Contents pane first, which is the portal's order too.
        var layers = await QueuedTask.Run(() => view.Map.GetLayersAsFlattenedList().OfType<FeatureLayer>().ToList());
        var plan = new List<(FeatureLayer Layer, (string ItemId, int? LayerIndex)? Source, string? Tag, ItemSummary? Existing)>();
        var itemsApi = new ItemsApi(session.Client);
        foreach (var l in layers)
        {
            var source = await LayerExport.PortalSourceAsync(l, portal);
            // A layer that is not from the portal may still be a feature class that was published before.
            var tag = source is null ? await LayerExport.SourceTagAsync(l, portal) : null;
            plan.Add((l, source, tag, await LayerExport.FindOnPortalAsync(itemsApi, tag, CancellationToken.None)));
        }
        var local = plan.Where(p => p.Source is null).ToList();
        var reusable = local.Where(p => p.Existing is not null).ToList();
        if (plan.Count == 0) { ProMessageBox.Show("This map has no feature layers to publish."); return; }
        var filtered = new List<string>();
        foreach (var (l, src, _, _) in plan) if (src is null && (await LayerExport.DefinitionQueryAsync(l)).Length > 0) filtered.Add(l.Name);
        var note = (filtered.Count > 0 ? $"{string.Join(", ", filtered)} {(filtered.Count == 1 ? "has a filter" : "have filters")} on {(filtered.Count == 1 ? "it" : "them")}, so only matching features are published. " : "") + (local.Count > 0
            ? $"{local.Count} layer(s) are not in the map from the portal: {string.Join(", ", local.Select(l => l.Layer.Name))}."
            : "");
        if (reusable.Count > 0)
            note += $" Already on the portal, so the existing layer can be used instead of uploading again: {string.Join(", ", reusable.Select(r => $"{r.Layer.Name} (\"{r.Existing!.Title}\")"))}.";
        note = note.Trim();

        await PublishDialog.RunAsync($"Publish map \"{view.Map.Name}\"", note, view.Map.Name, 0, async (choice, progress, ct) =>
        {
            var (title, access) = (choice.Title, choice.Access);
            var api = new ItemsApi(session.Client!);
            var pipeline = new PublishPipeline(session.Client!);
            var created = new List<string>(); // items this run made, removed again if it does not finish
            try
            {
                var mapLayers = new List<MapBuilder.MapLayer>();
                var done = 0;
                var notes = new List<string>();
                foreach (var (layer, source, tag, existing) in plan)
                {
                    ct.ThrowIfCancellationRequested();
                    var (visible, opacity) = await QueuedTask.Run(() => (layer.IsVisible, 1.0 - layer.Transparency / 100.0));
                    string itemId, layerKey;
                    if (source is { } k)
                    {
                        var detail = await api.GetAsync(k.ItemId, ct);
                        layerKey = MapBuilder.LayerIdAt(detail, k.LayerIndex ?? 0)
                            ?? throw new PortalException($"\"{layer.Name}\" points at a layer the portal does not have any more.");
                        itemId = k.ItemId;
                    }
                    else if (choice.ReuseExisting && existing is not null)
                    {
                        // Same feature class, already on the portal: point the map at it. Nothing is uploaded or changed in the source.
                        var detail = await api.GetAsync(existing.Id, ct);
                        layerKey = MapBuilder.LayerIdAt(detail, 0)
                            ?? throw new PortalException($"The portal layer \"{existing.Title}\" has no layers in it.");
                        itemId = existing.Id;
                        notes.Add($"{layer.Name}: used the layer already on the portal (\"{existing.Title}\").");
                    }
                    else
                    {
                        progress.Report((5 + 75.0 * done / plan.Count, $"Publishing {layer.Name}"));
                        var file = await LayerExport.ToGeoJsonAsync(layer, false, notes.Add);
                        try
                        {
                            // Tagged with its source so the next map that holds this feature class finds it.
                            var o = await pipeline.PublishFileAsync(file, layer.Name, null, access, null, null, ct, created.Add, tag is null ? null : new[] { tag });
                            itemId = o.ItemId; layerKey = o.LayerIds[0];
                        }
                        finally { try { File.Delete(file); } catch (IOException) { } }
                    }
                    mapLayers.Add(new MapBuilder.MapLayer(layer.Name, itemId, layerKey, visible, opacity));
                    done++;
                }

                progress.Report((90, "Creating the map"));
                var (lng, lat, zoom) = await QueuedTask.Run(() =>
                {
                    var cam = view.Camera;
                    var centre = GeometryEngine.Instance.Project(MapPointBuilderEx.CreateMapPoint(cam.X, cam.Y, cam.SpatialReference), SpatialReferences.WGS84) as MapPoint;
                    var latitude = centre?.Y ?? 0;
                    return (centre?.X ?? 0, latitude, MapBuilder.ZoomForScale(cam.Scale, latitude));
                });
                var item = await api.CreateAsync("map", title, MapBuilder.Build(mapLayers, lng, lat, zoom), null, access, ct);
                progress.Report((100, "Published."));
                ProMessageBox.Show($"\"{item.Title}\" is on the portal." + (notes.Count > 0 ? "\n\n" + string.Join("\n", notes) : ""), "GratisGIS");
            }
            catch
            {
                foreach (var id in created)
                    try { await api.DeleteAsync(id, CancellationToken.None); } catch (PortalException) { /* the portal trash keeps it */ }
                throw;
            }
        }, null, reusable.Count);
    }
}
