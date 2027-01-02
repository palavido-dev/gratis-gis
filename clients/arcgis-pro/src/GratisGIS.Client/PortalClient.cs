// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using GratisGIS.Client.Auth;

namespace GratisGIS.Client;

/// <summary>Supplies the bearer credential for each call, refreshing when needed.</summary>
public interface ICredentialProvider
{
    Task<string> GetBearerAsync(CancellationToken ct);

    /// <summary>Called after a 401 so the provider can refresh once. Returns false if it cannot.</summary>
    Task<bool> RefreshAfterUnauthorizedAsync(CancellationToken ct);
}

/// <summary>A personal API key (<c>ggk_...</c>) used as the bearer. Works for accounts that cannot use a browser.</summary>
public sealed class ApiKeyCredential : ICredentialProvider
{
    private readonly string _key;
    public ApiKeyCredential(string key) => _key = key.Trim();
    public Task<string> GetBearerAsync(CancellationToken ct) => Task.FromResult(_key);
    public Task<bool> RefreshAfterUnauthorizedAsync(CancellationToken ct) => Task.FromResult(false);
}

/// <summary>The browser sign-in session: access token with refresh, persisted through a token store.</summary>
public sealed class OAuthCredential : ICredentialProvider
{
    private readonly OAuthClient _oauth;
    private readonly ITokenStore _store;
    private readonly string _portalUrl;
    private readonly Func<DateTimeOffset> _now;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private TokenSet? _tokens;

    public OAuthCredential(OAuthClient oauth, ITokenStore store, string portalUrl, TokenSet? initial = null, Func<DateTimeOffset>? now = null)
    {
        _oauth = oauth; _store = store; _portalUrl = portalUrl; _now = now ?? (() => DateTimeOffset.UtcNow);
        _tokens = initial ?? store.Load(portalUrl);
    }

    public bool HasSession => _tokens is { } t && (!t.AccessIsStale(_now()) || t.CanRefresh(_now()));

    public async Task<string> GetBearerAsync(CancellationToken ct)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var t = _tokens ?? throw new PortalException("You are not signed in.");
            if (t.AccessIsStale(_now()))
            {
                if (!t.CanRefresh(_now())) throw new PortalException("Your sign-in has expired. Sign in again.");
                t = await RefreshLockedAsync(t, ct).ConfigureAwait(false);
            }
            return t.AccessToken;
        }
        finally { _gate.Release(); }
    }

    public async Task<bool> RefreshAfterUnauthorizedAsync(CancellationToken ct)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_tokens is not { } t || !t.CanRefresh(_now())) return false;
            await RefreshLockedAsync(t, ct).ConfigureAwait(false);
            return true;
        }
        finally { _gate.Release(); }
    }

    private async Task<TokenSet> RefreshLockedAsync(TokenSet t, CancellationToken ct)
    {
        var next = await _oauth.RefreshAsync(t, ct).ConfigureAwait(false);
        // Keycloak may omit a new refresh token; keep the old one then.
        if (string.IsNullOrEmpty(next.RefreshToken)) next = next with { RefreshToken = t.RefreshToken, RefreshExpiresAt = t.RefreshExpiresAt };
        _tokens = next;
        _store.Save(_portalUrl, next);
        return next;
    }

    /// <summary>How long ending a sign-in on the server may take before we stop waiting.</summary>
    public static readonly TimeSpan RevokeLimit = TimeSpan.FromSeconds(10);

    /// <summary>
    /// Forget the sign-in on this computer first, so it is gone even if the portal cannot be reached or Pro is
    /// closed meanwhile; then ask the server to end it, for at most <see cref="RevokeLimit"/>.
    /// </summary>
    public async Task SignOutAsync()
    {
        var t = _tokens;
        _tokens = null;
        _store.Clear(_portalUrl);
        if (t is null) return;
        using var cts = new CancellationTokenSource(RevokeLimit);
        await _oauth.RevokeAsync(t, cts.Token).ConfigureAwait(false);
    }
}

/// <summary>Authenticated JSON and multipart calls against <c>{portal}/api</c>.</summary>
public sealed class PortalClient
{
    private readonly HttpClient _http;
    private readonly ICredentialProvider _cred;
    public string PortalUrl { get; }
    public string ApiBase { get; }

    public PortalClient(HttpClient http, string portalUrl, PortalInfo info, ICredentialProvider cred)
    {
        _http = http; _cred = cred; PortalUrl = portalUrl; ApiBase = info.ApiBaseUrl;
    }

    public async Task<JsonElement> JsonAsync(HttpMethod method, string path, object? body = null,
        IEnumerable<KeyValuePair<string, string>>? query = null, CancellationToken ct = default)
    {
        using var res = await SendAsync(() =>
        {
            var req = new HttpRequestMessage(method, Url(path, query));
            if (body is not null) req.Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");
            return req;
        }, ct).ConfigureAwait(false);
        var text = await res.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        if (text.Length == 0) text = "{}";
        using var doc = JsonDocument.Parse(text);
        return doc.RootElement.Clone();
    }

    /// <param name="openFile">Opens the file afresh for each attempt: a stream is consumed (and disposed) by a failed send.</param>
    public async Task<JsonElement> UploadAsync(string path, string fieldName, string fileName, Func<Stream> openFile, CancellationToken ct = default)
    {
        using var res = await SendAsync(() =>
        {
            var form = new MultipartFormDataContent();
            var file = new StreamContent(openFile()); // disposed with the request, along with the stream
            file.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
            form.Add(file, fieldName, fileName);
            return new HttpRequestMessage(HttpMethod.Post, Url(path, null)) { Content = form };
        }, ct).ConfigureAwait(false);
        using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync(ct).ConfigureAwait(false));
        return doc.RootElement.Clone();
    }

    private string Url(string path, IEnumerable<KeyValuePair<string, string>>? query)
    {
        var url = ApiBase + (path.StartsWith('/') ? path : "/" + path);
        if (query is null) return url;
        var qs = string.Join('&', query.Select(p => $"{Uri.EscapeDataString(p.Key)}={Uri.EscapeDataString(p.Value)}"));
        return qs.Length == 0 ? url : url + "?" + qs;
    }

    private async Task<HttpResponseMessage> SendAsync(Func<HttpRequestMessage> make, CancellationToken ct)
    {
        for (var attempt = 0; ; attempt++)
        {
            using var req = make();
            req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", await _cred.GetBearerAsync(ct).ConfigureAwait(false));
            req.Headers.Accept.ParseAdd("application/json");
            HttpResponseMessage res;
            try { res = await _http.SendAsync(req, ct).ConfigureAwait(false); }
            catch (HttpRequestException ex) { throw new PortalException($"Could not reach {PortalUrl}.", null, ex); }
            // The client's own timeout looks like a cancel. When the person did not ask for a cancel, it is the portal not answering.
            catch (OperationCanceledException ex) when (!ct.IsCancellationRequested)
            {
                throw new PortalException($"{PortalUrl} did not answer in time.", null, ex) { TimedOut = true };
            }
            if (res.StatusCode == HttpStatusCode.Unauthorized && attempt == 0 && await _cred.RefreshAfterUnauthorizedAsync(ct).ConfigureAwait(false))
            {
                res.Dispose();
                continue;
            }
            if (res.IsSuccessStatusCode) return res;
            var (detail, code) = await ReadErrorAsync(res, ct).ConfigureAwait(false);
            var status = (int)res.StatusCode;
            res.Dispose();
            // The API names this case: a valid token from a client the portal does not allow.
            if (status == 401 && detail.Contains("allowed client", StringComparison.OrdinalIgnoreCase))
                throw new PortalException(PortalException.ClientNotAllowedMessage, 401) { ClientNotAllowed = true };
            throw new PortalException(status switch
            {
                401 => "The portal did not accept your sign-in. Sign in again.",
                403 => $"You do not have permission to do that. {detail}".Trim(),
                404 => $"The portal could not find that. {detail}".Trim(),
                _ => $"The portal answered HTTP {status}. {detail}".Trim(),
            }, status) { Code = code };
        }
    }

    private static async Task<(string Message, string? Code)> ReadErrorAsync(HttpResponseMessage res, CancellationToken ct)
    {
        try
        {
            using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync(ct).ConfigureAwait(false));
            if (doc.RootElement.ValueKind == JsonValueKind.Object)
            {
                var code = doc.RootElement.TryGetProperty("code", out var c) && c.ValueKind == JsonValueKind.String ? c.GetString() : null;
                if (doc.RootElement.TryGetProperty("message", out var m))
                    return (m.ValueKind == JsonValueKind.String ? m.GetString() ?? "" : string.Join(" ", m.EnumerateArray().Select(x => x.ToString())), code);
                return ("", code);
            }
        }
        catch (JsonException) { }
        return ("", null);
    }
}
