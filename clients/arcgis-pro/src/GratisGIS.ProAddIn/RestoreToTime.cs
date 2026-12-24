// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: written from the Pro SDK reference without Pro to compile in.
using System.Diagnostics;
using ArcGIS.Desktop.Mapping;
using GratisGIS.Client;
using GratisGIS.Client.Publish;
using ProButton = ArcGIS.Desktop.Framework.Contracts.Button;
using ProMessageBox = ArcGIS.Desktop.Framework.Dialogs.MessageBox;

namespace GratisGIS.ProAddIn;

/// <summary>
/// Opens the portal's "Restore to a time" page for the selected layer. The screens live in the portal, so Pro
/// and the browser share one code base; this button only finds the layer's portal item and opens its page.
/// </summary>
internal sealed class RestoreToTimeButton : ProButton
{
    protected override async void OnClick()
    {
        try
        {
            var session = GratisModule.Current.Session;
            if (session.Client is null || session.PortalUrl is null)
            {
                CatalogViewModel.Show();
                ProMessageBox.Show("Sign in to your GratisGIS portal first, in the GratisGIS Catalog pane.", "GratisGIS");
                return;
            }
            var layer = MapView.Active?.GetSelectedLayers().OfType<FeatureLayer>().FirstOrDefault();
            if (layer is null)
            {
                ProMessageBox.Show("Select a GratisGIS layer in the Contents pane first.", "GratisGIS");
                return;
            }
            var source = await LayerExport.PortalSourceAsync(layer, session.PortalUrl);
            if (source is null)
            {
                ProMessageBox.Show($"\"{layer.Name}\" is not a layer from your GratisGIS portal. Restore works on a layer you added from the GratisGIS Catalog.", "GratisGIS");
                return;
            }
            // Pro stores the portal's own layer number, which is not the layer's place in the item's list.
            var item = await new ItemsApi(session.Client!).GetAsync(source.Value.ItemId);
            var title = item.TryGetProperty("title", out var tt) && tt.GetString() is { } ts ? ts : "";
            var numbering = await LayerNumbering.FetchAsync(session.Client!, source.Value.ItemId, title);
            var layerId = LayerNumbering.Resolve(numbering, source.Value.LayerIndex, item);
            if (layerId is null)
            {
                ProMessageBox.Show(LayerNumbering.NotFoundMessage(layer.Name, numbering), "GratisGIS");
                return;
            }
            // Say why in Pro rather than opening a page that answers "not found".
            if (await RestoreLink.CheckAsync(session.Client!, source.Value.ItemId, layerId, layer.Name) is { } why)
            {
                ProMessageBox.Show(why, "GratisGIS");
                return;
            }
            var url = RestoreLink.PageUrl(session.PortalUrl, source.Value.ItemId, layerId);
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        }
        catch (Exception ex) { ProMessageBox.Show("Could not open the restore page: " + ex.Message, "GratisGIS"); }
    }
}
