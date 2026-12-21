// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: written from the Pro SDK reference without Pro to compile in.
using System.Windows;
using System.Windows.Controls;
using ArcGIS.Core.Geometry;
using ArcGIS.Desktop.Core.Geoprocessing;
using ArcGIS.Desktop.Framework;
using ArcGIS.Desktop.Framework.Contracts;
using ArcGIS.Desktop.Framework.Dialogs;
using ArcGIS.Desktop.Framework.Threading.Tasks;
using ArcGIS.Desktop.Mapping;
using GratisGIS.Client;
using GratisGIS.Client.Publish;

namespace GratisGIS.ProAddIn;

/// <summary>Export a Pro layer to GeoJSON (WGS84) in a temp folder. The portal does the rest.</summary>
internal static class LayerExport
{
    public static async Task<string> ToGeoJsonAsync(FeatureLayer layer, CancellationToken ct)
    {
        var path = Path.Combine(Path.GetTempPath(), $"gratisgis-{Guid.NewGuid():N}.geojson");
        // conversion.FeaturesToJSON honours the layer's selection and definition query.
        var args = Geoprocessing.MakeValueArray(layer, path, "NOT_FORMATTED", "NO_Z_VALUES", "NO_M_VALUES", "GEOJSON", "WGS84", "USE_FIELD_NAME");
        var result = await Geoprocessing.ExecuteToolAsync("conversion.FeaturesToJSON", args, null, null, null, GPExecuteToolFlags.None);
        if (result.IsFailed || !File.Exists(path))
            throw new PortalException("Pro could not export the layer: " + string.Join(" ", result.Messages.Select(m => m.Text)));
        return path;
    }
}

/// <summary>A small "name it, choose who sees it, publish" window with progress.</summary>
internal static class PublishDialog
{
    public static async Task<bool> RunAsync(string heading, string defaultTitle, Func<string, string, IProgress<(double, string)>, CancellationToken, Task> publish)
    {
        var title = new TextBox { Text = defaultTitle, Margin = new Thickness(0, 2, 0, 10) };
        var access = new ComboBox { ItemsSource = new[] { "Only me", "My organization", "Everyone" }, SelectedIndex = 0, Margin = new Thickness(0, 2, 0, 10) };
        var bar = new ProgressBar { Height = 6, Minimum = 0, Maximum = 100, Margin = new Thickness(0, 0, 0, 4) };
        var msg = new TextBlock { TextWrapping = TextWrapping.Wrap, MinHeight = 32 };
        var go = new Button { Content = "Publish", Padding = new Thickness(14, 4, 14, 4), IsDefault = true };
        var cancel = new Button { Content = "Cancel", Padding = new Thickness(14, 4, 14, 4), Margin = new Thickness(8, 0, 0, 0), IsCancel = true };
        var panel = new StackPanel { Margin = new Thickness(16) };
        panel.Children.Add(new TextBlock { Text = heading, FontSize = 16, FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 0, 12) });
        panel.Children.Add(new TextBlock { Text = "Title" }); panel.Children.Add(title);
        panel.Children.Add(new TextBlock { Text = "Who can see it" }); panel.Children.Add(access);
        panel.Children.Add(bar); panel.Children.Add(msg);
        panel.Children.Add(new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(0, 10, 0, 0), Children = { go, cancel } });
        var win = new ProWindow { Content = panel, Title = "GratisGIS", Width = 420, SizeToContent = SizeToContent.Height, WindowStartupLocation = WindowStartupLocation.CenterOwner, Owner = FrameworkApplication.Current.MainWindow };

        var cts = new CancellationTokenSource();
        var published = false;
        cancel.Click += (_, _) => { cts.Cancel(); };
        go.Click += async (_, _) =>
        {
            go.IsEnabled = title.IsEnabled = access.IsEnabled = false;
            var progress = new Progress<(double Percent, string Message)>(p => { bar.Value = p.Percent; msg.Text = p.Message; });
            try
            {
                await publish(title.Text.Trim(), new[] { "private", "org", "public" }[access.SelectedIndex], progress, cts.Token);
                published = true;
                win.Close();
            }
            catch (OperationCanceledException) { win.Close(); }
            catch (Exception ex) when (ex is PortalException or NoLayersProbedException)
            {
                msg.Text = ex.Message; go.IsEnabled = title.IsEnabled = access.IsEnabled = true;
            }
        };
        win.ShowDialog();
        return published;
    }
}

internal sealed class PublishLayerButton : Button
{
    protected override async void OnClick()
    {
        var session = GratisModule.Current.Session;
        if (session.Client is null) { CatalogViewModel.Show(); MessageBox.Show("Sign in to your GratisGIS portal first, in the GratisGIS Catalog pane."); return; }
        var layer = MapView.Active?.GetSelectedLayers().OfType<FeatureLayer>().FirstOrDefault();
        if (layer is null) { MessageBox.Show("Select a feature layer in the Contents pane first."); return; }

        await PublishDialog.RunAsync($"Publish \"{layer.Name}\"", layer.Name, async (title, access, progress, ct) =>
        {
            progress.Report((2, "Exporting from Pro"));
            var file = await QueuedTask.Run(() => LayerExport.ToGeoJsonAsync(layer, ct).GetAwaiter().GetResult());
            try
            {
                var outcome = await new PublishPipeline(session.Client!).PublishFileAsync(file, title, null, access, progress, null, ct);
                progress.Report((100, "Published."));
                MessageBox.Show($"\"{outcome.Title}\" is on the portal.", "GratisGIS");
            }
            finally { try { File.Delete(file); } catch (IOException) { } }
        });
    }
}

internal sealed class PublishMapButton : Button
{
    protected override async void OnClick()
    {
        var session = GratisModule.Current.Session;
        if (session.Client is null || session.PortalUrl is null) { CatalogViewModel.Show(); MessageBox.Show("Sign in to your GratisGIS portal first, in the GratisGIS Catalog pane."); return; }
        var view = MapView.Active;
        if (view is null) { MessageBox.Show("Open a map first."); return; }

        // Which layers are already on the portal, and which are local and need publishing first.
        var plan = await QueuedTask.Run(() =>
            view.Map.GetLayersAsFlattenedList().OfType<FeatureLayer>()
                .Select(l => (Layer: l, Url: (l.GetDataConnection() as ArcGIS.Core.CIM.CIMStandardDataConnection)?.WorkspaceConnectionString ?? ""))
                .ToList());
        var local = plan.Where(p => FeatureServer.ParseLayerUrl(session.PortalUrl!, UrlOf(p.Layer, p.Url)) is null).ToList();
        if (local.Count > 0)
        {
            var ok = MessageBox.Show($"{local.Count} layer(s) in this map are not on the portal yet:\n\n{string.Join("\n", local.Select(l => "  " + l.Layer.Name))}\n\nThey will be published first.",
                "Publish map", MessageBoxButton.OKCancel);
            if (ok != MessageBoxResult.OK) return;
        }

        await PublishDialog.RunAsync($"Publish map \"{view.Map.Name}\"", view.Map.Name, async (title, access, progress, ct) =>
        {
            var mapLayers = new List<MapBuilder.MapLayer>();
            var pipeline = new PublishPipeline(session.Client!);
            var step = 0;
            foreach (var (layer, url) in plan.AsEnumerable().Reverse()) // portal order is bottom first
            {
                ct.ThrowIfCancellationRequested();
                var known = FeatureServer.ParseLayerUrl(session.PortalUrl!, UrlOf(layer, url));
                var visible = await QueuedTask.Run(() => layer.IsVisible);
                var opacity = await QueuedTask.Run(() => 1.0 - layer.Transparency / 100.0);
                if (known is { } k)
                {
                    mapLayers.Add(new MapBuilder.MapLayer(layer.Name, k.ItemId, null, visible, opacity));
                }
                else
                {
                    progress.Report((10 + 70.0 * step / plan.Count, $"Publishing {layer.Name}"));
                    var file = await QueuedTask.Run(() => LayerExport.ToGeoJsonAsync(layer, ct).GetAwaiter().GetResult());
                    try
                    {
                        var sub = new Progress<(double, string)>(_ => { });
                        var o = await pipeline.PublishFileAsync(file, layer.Name, null, access, sub, null, ct);
                        mapLayers.Add(new MapBuilder.MapLayer(layer.Name, o.ItemId, o.LayerIds[0], visible, opacity));
                    }
                    finally { try { File.Delete(file); } catch (IOException) { } }
                }
                step++;
            }

            progress.Report((90, "Creating the map"));
            var (lng, lat, zoom) = await QueuedTask.Run(() =>
            {
                var cam = view.Camera;
                var centre = GeometryEngine.Instance.Project(MapPointBuilderEx.CreateMapPoint(cam.X, cam.Y, cam.SpatialReference), SpatialReferences.WGS84) as MapPoint;
                var lat = centre?.Y ?? 0;
                return (centre?.X ?? 0, lat, MapBuilder.ZoomForScale(cam.Scale, lat));
            });
            var data = MapBuilder.Build(mapLayers, lng, lat, zoom);
            var item = await new ItemsApi(session.Client!).CreateAsync("map", title, data, null, access, ct);
            progress.Report((100, "Published."));
            MessageBox.Show($"\"{item.Title}\" is on the portal.", "GratisGIS");
        });
    }

    private static string UrlOf(FeatureLayer layer, string fromConnection)
    {
        // A layer added from a URL keeps it in the connection string or the layer's URI.
        var u = fromConnection;
        if (string.IsNullOrEmpty(u)) u = layer.URI ?? "";
        return u;
    }
}
