// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client;

/// <summary>The public discovery document at <c>/api/portal-info</c>.</summary>
/// <param name="AttachmentLimitBytes">The largest file the portal takes as an attachment, when the portal says so (limits.attachmentMaxBytes). Null when it does not; use <see cref="Move.AttachmentLimit.For"/>.</param>
public sealed record PortalInfo(string Name, string Version, string ApiBaseUrl, string OidcIssuer, long? AttachmentLimitBytes = null)
{
    public static PortalInfo Parse(string json)
    {
        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object) throw new FormatException("Portal info is not a JSON object.");
        var api = Obj(root, "api");
        var auth = Obj(root, "auth");
        var type = Str(auth, "type");
        if (type != "oidc") throw new FormatException($"Unsupported sign-in type '{type}'.");
        long? limit = null;
        if (root.TryGetProperty("limits", out var lim) && lim.ValueKind == JsonValueKind.Object
            && lim.TryGetProperty("attachmentMaxBytes", out var am) && am.ValueKind == JsonValueKind.Number && am.TryGetInt64(out var bytes) && bytes > 0)
            limit = bytes;
        return new PortalInfo(Str(root, "name"), Str(root, "version"), Str(api, "baseUrl").TrimEnd('/'), Str(auth, "issuer").TrimEnd('/'), limit);
    }

    private static JsonElement Obj(JsonElement e, string name) =>
        e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Object ? v : throw new FormatException($"Portal info is missing '{name}'.");

    private static string Str(JsonElement e, string name) =>
        e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String && v.GetString() is { Length: > 0 } s
            ? s : throw new FormatException($"Portal info is missing '{name}'.");
}

public sealed class PortalException : Exception
{
    public int? StatusCode { get; }
    /// <summary>True when the portal refused a sign-in it should have accepted because this portal does not allow the add-in's sign-in client. Signing in again cannot help.</summary>
    public bool ClientNotAllowed { get; init; }
    /// <summary>The portal's stable error code (for example upload_content_mismatch), when the answer carried one. Match on this, never on the text.</summary>
    public string? Code { get; init; }
    /// <summary>True when the portal did not answer in time. The request may or may not have been carried out, so the caller asks the portal what it holds before deciding anything.</summary>
    public bool TimedOut { get; init; }
    public const string ClientNotAllowedMessage =
        "This portal is not set up for the ArcGIS Pro add-in yet. An administrator has to allow the add-in sign-in client (arcgis-pro-addin). " +
        "Until then, sign in with a personal API key instead.";
    public PortalException(string message, int? statusCode = null, Exception? inner = null) : base(message, inner) => StatusCode = statusCode;
}

public static class PortalDiscovery
{
    /// <summary>Turn what a person typed into a clean portal base URL.</summary>
    public static string NormalizeUrl(string input)
    {
        var s = (input ?? "").Trim();
        if (s.Length == 0) throw new PortalException("Enter the address of your GratisGIS portal.");
        if (!s.Contains("://", StringComparison.Ordinal)) s = "https://" + s;
        if (!Uri.TryCreate(s, UriKind.Absolute, out var uri) || (uri.Scheme != "https" && uri.Scheme != "http"))
            throw new PortalException("That does not look like a web address.");
        // Tokens and keys go with every call, so no clear text except to this computer.
        if (uri.Scheme == "http" && !uri.IsLoopback)
            throw new PortalException("The portal address must start with https://.");
        var path = uri.AbsolutePath.TrimEnd('/');
        if (path.EndsWith("/api", StringComparison.OrdinalIgnoreCase)) path = path[..^4];
        return $"{uri.Scheme}://{uri.Authority}{path}";
    }

    public static async Task<(PortalInfo Info, string PortalUrl)> DiscoverAsync(HttpClient http, string input, CancellationToken ct = default)
    {
        var url = NormalizeUrl(input);
        string body;
        try
        {
            using var res = await http.GetAsync($"{url}/api/portal-info", ct).ConfigureAwait(false);
            if (!res.IsSuccessStatusCode)
                throw new PortalException($"{url} answered HTTP {(int)res.StatusCode}. Is that a GratisGIS portal?", (int)res.StatusCode);
            body = await res.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        }
        catch (HttpRequestException ex)
        {
            throw new PortalException($"Could not reach {url}.", null, ex);
        }
        try { return (PortalInfo.Parse(body), url); }
        catch (Exception ex) when (ex is FormatException or JsonException)
        {
            throw new PortalException($"{url} does not look like a GratisGIS portal.", null, ex);
        }
    }
}
