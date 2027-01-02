// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text;
using System.Text.Json;

namespace GratisGIS.Client;

/// <summary>
/// The ArcGIS-compatible FeatureServer every data layer already has.
/// Pro adds layers from these URLs; this builds them and signs in.
/// </summary>
public static class FeatureServer
{
    /// <summary>Mirrors <c>serviceName()</c> in portal-api: a readable slug, then the item id.</summary>
    public static string ServiceName(string itemId, string title)
    {
        var normalized = title.Normalize(NormalizationForm.FormKD);
        var sb = new StringBuilder();
        var lastUnderscore = false;
        foreach (var ch in normalized)
        {
            if (ch < 128 && char.IsLetterOrDigit(ch)) { sb.Append(ch); lastUnderscore = false; }
            else if (!lastUnderscore) { sb.Append('_'); lastUnderscore = true; }
        }
        var slug = sb.ToString().Trim('_');
        if (slug.Length > 60) slug = slug[..60];
        return slug.Length > 0 ? $"{slug}_{itemId}" : itemId;
    }

    public static string ServiceUrl(string portalUrl, string itemId, string title) =>
        $"{portalUrl.TrimEnd('/')}/api/geoservices/rest/services/{ServiceName(itemId, title)}/FeatureServer";

    public static string LayerUrl(string portalUrl, string itemId, string title, int layerIndex) =>
        $"{ServiceUrl(portalUrl, itemId, title)}/{layerIndex}";

    private static readonly System.Text.RegularExpressions.Regex ServiceUrlPattern = new(
        @"/api/geoservices/rest/services/(?<name>[^/?#]+)/FeatureServer(?:/(?<layer>\d+))?",
        System.Text.RegularExpressions.RegexOptions.IgnoreCase | System.Text.RegularExpressions.RegexOptions.Compiled);
    private static readonly System.Text.RegularExpressions.Regex UuidTail = new(
        @"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$",
        System.Text.RegularExpressions.RegexOptions.IgnoreCase | System.Text.RegularExpressions.RegexOptions.Compiled);

    /// <summary>
    /// The item and layer number behind a layer URL in a Pro map, or null when the URL
    /// is not a FeatureServer of this portal. Used to tell portal layers from local ones.
    /// </summary>
    public static (string ItemId, int? LayerIndex)? ParseLayerUrl(string portalUrl, string url)
    {
        if (!url.StartsWith(portalUrl.TrimEnd('/') + "/", StringComparison.OrdinalIgnoreCase)) return null;
        var m = ServiceUrlPattern.Match(url);
        if (!m.Success) return null;
        var id = UuidTail.Match(m.Groups["name"].Value);
        if (!id.Success) return null;
        return (id.Groups[1].Value.ToLowerInvariant(), m.Groups["layer"].Success ? int.Parse(m.Groups["layer"].Value) : null);
    }

    /// <summary>
    /// The same, from how Pro stores a web feature layer: the connection string reads
    /// <c>URL=https://.../FeatureServer</c> (maybe with <c>;TOKEN=...</c>) and the layer number is the dataset.
    /// </summary>
    public static (string ItemId, int? LayerIndex)? ParseConnection(string portalUrl, string? connectionString, string? dataset)
    {
        if (string.IsNullOrWhiteSpace(connectionString)) return null;
        var url = connectionString!.Trim();
        foreach (var part in url.Split(';', StringSplitOptions.RemoveEmptyEntries))
            if (part.StartsWith("URL=", StringComparison.OrdinalIgnoreCase)) { url = part[4..].Trim(); break; }
        var q = url.IndexOfAny(new[] { '?', '#' });
        if (q >= 0) url = url[..q];
        var parsed = ParseLayerUrl(portalUrl, url);
        if (parsed is null) return null;
        if (int.TryParse(dataset, out var n)) return (parsed.Value.ItemId, n);
        return parsed;
    }

    public static string TokenUrl(string portalUrl) => $"{portalUrl.TrimEnd('/')}/api/geoservices/tokens/generateToken";

    /// <summary>Sign in the way Esri clients do: user name plus a personal API key as the password.</summary>
    public static async Task<(string Token, DateTimeOffset Expires)> GenerateTokenAsync(
        HttpClient http, string portalUrl, string username, string apiKey, int minutes = 60, CancellationToken ct = default)
    {
        using var res = await http.PostAsync(TokenUrl(portalUrl), new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["username"] = username, ["password"] = apiKey, ["expiration"] = minutes.ToString(), ["f"] = "json", ["client"] = "requestip",
        }), ct).ConfigureAwait(false);
        using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync(ct).ConfigureAwait(false));
        var r = doc.RootElement;
        if (r.TryGetProperty("token", out var t) && t.GetString() is { Length: > 0 } token)
        {
            var ms = r.TryGetProperty("expires", out var e) && e.TryGetInt64(out var v) ? v : DateTimeOffset.UtcNow.AddMinutes(minutes).ToUnixTimeMilliseconds();
            return (token, DateTimeOffset.FromUnixTimeMilliseconds(ms));
        }
        throw new PortalException("The portal would not give Pro a layer token. Sign in again.", (int)res.StatusCode);
    }
}
