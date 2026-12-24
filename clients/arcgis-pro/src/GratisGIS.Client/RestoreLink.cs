// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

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

    /// <summary>
    /// Asks the portal whether this person may restore this layer and whether the feature is on, so the button
    /// can say why in Pro instead of leaving someone on a "not found" page. Returns null when the page will
    /// open, otherwise the plain message to show.
    /// </summary>
    public static async Task<string?> CheckAsync(PortalClient client, string itemId, string layerId, string layerName, CancellationToken ct = default)
    {
        try
        {
            var doc = await client.JsonAsync(HttpMethod.Get,
                $"/items/{Uri.EscapeDataString(itemId)}/layers/{Uri.EscapeDataString(layerId)}/restore/available", null, null, ct).ConfigureAwait(false);
            return doc.ValueKind == JsonValueKind.Object && doc.TryGetProperty("available", out var a) && a.ValueKind == JsonValueKind.True
                ? null
                : NotAvailableMessage;
        }
        catch (PortalException e) when (e.StatusCode == 403)
        {
            return $"Only the owner of \"{layerName}\" or a portal administrator can restore it to an earlier time.";
        }
        catch (PortalException e) when (e.StatusCode == 404)
        {
            return NotAvailableMessage;
        }
    }

    /// <summary>The portal answers 404 while the feature is switched off, and on a portal too old to have it.</summary>
    public const string NotAvailableMessage = "This portal does not have Restore to a time switched on, or it is too old to have it. Ask a portal administrator.";
}
