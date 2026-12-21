// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: written from the Pro SDK reference without Pro to compile in.
using System.Windows;
using System.Windows.Controls;
using ArcGIS.Core.CIM;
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
    /// <summary>Call from the UI thread: ExecuteToolAsync does its own threading.</summary>
    public static async Task<string> ToGeoJsonAsync(FeatureLayer layer)
    {
        var path = Path.Combine(Path.GetTempPath(), $"gratisgis-{Guid.NewGuid():N}.geojson");
        // conversion.FeaturesToJSON honours the layer's selection and definition query.
        var args = Geoprocessing.MakeValueArray(layer, path, "NOT_FORMATTED", "NO_Z_VALUES", "NO_M_VALUES", "GEOJSON", "WGS84", "USE_FIELD_NAME");
        var result = await Geoprocessing.ExecuteToolAsync("conversion.FeaturesToJSON", args, null, null, null, GPExecuteToolFlags.None);
        if (result.IsFailed || !File.Exists(path))
            throw new PortalException("Pro could not export the layer: " + string.Join(" ", result.Messages.Select(m => m.Text)));
        return path;
    }

    /// <summary>How many features are selected, so the dialog can say the export will be partial.</summary>
    public static Task<int> SelectedCountAsync(FeatureLayer layer) =>
        QueuedTask.Run(() => (int)layer.GetSelection().GetCount());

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

/// <summary>A small "name it, choose who sees it, publish" window with progress.</summary>
internal static class PublishDialog
{
    public static Task RunAsync(string heading, string note, string defaultTitle,
        Func<string, string, IProgress<(double, string)>, CancellationToken, Task> publish)
    {
        var title = new TextBox { Text = defaultTitle, Margin = new Thickness(0, 2, 0, 10) };
        var access = new ComboBox { ItemsSource = new[] { "Only me", "My organization", "Everyone" }, SelectedIndex = 0, Margin = new Thickness(0, 2, 0, 10) };
        var bar = new ProgressBar { Height = 6, Minimum = 0, Maximum = 100, Margin = new Thickness(0, 0, 0, 4) };
        var msg = new TextBlock { TextWrapping = TextWrapping.Wrap, MinHeight = 32 };
        var go = new WpfButton { Content = "Publish", Padding = new Thickness(14, 4, 14, 4), IsDefault = true };
        var cancel = new WpfButton { Content = "Cancel", Padding = new Thickness(14, 4, 14, 4), Margin = new Thickness(8, 0, 0, 0) };
        var panel = new StackPanel { Margin = new Thickness(16) };
        panel.Children.Add(new TextBlock { Text = heading, FontSize = 16, FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 0, 8) });
        if (note.Length > 0) panel.Children.Add(new TextBlock { Text = note, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 0, 0, 10) });
        panel.Children.Add(new TextBlock { Text = "Title" }); panel.Children.Add(title);
        panel.Children.Add(new TextBlock { Text = "Who can see it" }); panel.Children.Add(access);
        panel.Children.Add(bar); panel.Children.Add(msg);
        panel.Children.Add(new StackPanel { Orientation = System.Windows.Controls.Orientation.Horizontal, HorizontalAlignment = System.Windows.HorizontalAlignment.Right, Margin = new Thickness(0, 10, 0, 0), Children = { go, cancel } });
        var win = new ProWindow { Content = panel, Title = "GratisGIS", Width = 420, SizeToContent = SizeToContent.Height, WindowStartupLocation = WindowStartupLocation.CenterOwner, Owner = FrameworkApplication.Current.MainWindow };

        var cts = new CancellationTokenSource();
        var running = false;
        var closed = false;
        win.Closed += (_, _) => { closed = true; cts.Cancel(); };
        // Cancel stops the work when it is running; otherwise it just closes.
        cancel.Click += (_, _) => { if (running) { cts.Cancel(); cancel.IsEnabled = false; msg.Text = "Cancelling..."; } else win.Close(); };
        go.Click += async (_, _) =>
        {
            go.IsEnabled = title.IsEnabled = access.IsEnabled = false;
            running = true;
            var progress = new Progress<(double Percent, string Message)>(p => { if (!closed) { bar.Value = p.Percent; msg.Text = p.Message; } });
            try
            {
                await publish(title.Text.Trim(), new[] { "private", "org", "public" }[access.SelectedIndex], progress, cts.Token);
                if (!closed) win.Close();
            }
            catch (OperationCanceledException) { if (!closed) win.Close(); }
            catch (Exception ex)
            {
                running = false;
                if (closed) return;
                msg.Text = ex is PortalException or NoLayersProbedException ? ex.Message : "Something went wrong: " + ex.Message;
                go.IsEnabled = title.IsEnabled = access.IsEnabled = true; cancel.IsEnabled = true;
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
            var note = selected > 0
                ? $"{selected} feature(s) are selected on this layer, so only those will be published. Clear the selection to publish the whole layer."
                : "";
            await PublishDialog.RunAsync($"Publish \"{layer.Name}\"", note, layer.Name, async (title, access, progress, ct) =>
            {
                progress.Report((2, "Exporting from Pro"));
                var file = await LayerExport.ToGeoJsonAsync(layer);
                try
                {
                    var outcome = await new PublishPipeline(session.Client!).PublishFileAsync(file, title, null, access, progress, null, ct);
                    progress.Report((100, "Published."));
                    ProMessageBox.Show($"\"{outcome.Title}\" is on the portal.", "GratisGIS");
                }
                finally { try { File.Delete(file); } catch (IOException) { } }
            });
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
        var plan = new List<(FeatureLayer Layer, (string ItemId, int? LayerIndex)? Source)>();
        foreach (var l in layers) plan.Add((l, await LayerExport.PortalSourceAsync(l, portal)));
        var local = plan.Where(p => p.Source is null).ToList();
        if (plan.Count == 0) { ProMessageBox.Show("This map has no feature layers to publish."); return; }
        var note = local.Count > 0
            ? $"{local.Count} layer(s) are not on the portal yet and will be published first: {string.Join(", ", local.Select(l => l.Layer.Name))}. Selected features are the only ones sent for a layer that has a selection."
            : "";

        await PublishDialog.RunAsync($"Publish map \"{view.Map.Name}\"", note, view.Map.Name, async (title, access, progress, ct) =>
        {
            var api = new ItemsApi(session.Client!);
            var pipeline = new PublishPipeline(session.Client!);
            var created = new List<string>(); // items this run made, removed again if it does not finish
            try
            {
                var mapLayers = new List<MapBuilder.MapLayer>();
                var done = 0;
                foreach (var (layer, source) in plan)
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
                    else
                    {
                        progress.Report((5 + 75.0 * done / plan.Count, $"Publishing {layer.Name}"));
                        var file = await LayerExport.ToGeoJsonAsync(layer);
                        try
                        {
                            var o = await pipeline.PublishFileAsync(file, layer.Name, null, access, null, null, ct, created.Add);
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
                ProMessageBox.Show($"\"{item.Title}\" is on the portal.", "GratisGIS");
            }
            catch
            {
                foreach (var id in created)
                    try { await api.DeleteAsync(id, CancellationToken.None); } catch (PortalException) { /* the portal trash keeps it */ }
                throw;
            }
        });
    }
}
