// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client;

/// <summary>
/// Where the portal's "Restore to a time" page for a layer lives. The add-in opens it in the browser, which
/// already holds the person's sign-in, so there is one restore screen for the portal and for Pro.
/// </summary>
public static class RestoreLink
{
    /// <summary>
    /// <c>https://portal/items/{item}/restore?layer={layer id}</c>. Without a layer id the page opens the item's
    /// first layer. The page answers "not found" to anyone who is not the layer's owner or an admin, and
    /// while the portal has the feature switched off.
    /// </summary>
    public static string PageUrl(string portalUrl, string itemId, string? layerId)
    {
        var page = $"{portalUrl.TrimEnd('/')}/items/{Uri.EscapeDataString(itemId)}/restore";
        return string.IsNullOrWhiteSpace(layerId) ? page : $"{page}?layer={Uri.EscapeDataString(layerId)}";
    }
}
