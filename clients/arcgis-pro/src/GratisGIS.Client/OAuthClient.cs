// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Net;
using System.Text;
using System.Text.Json;

namespace GratisGIS.Client.Auth;

/// <summary>
/// Browser sign-in with PKCE against the portal's Keycloak realm, then
/// refresh. Same flow as the QGIS plugin: the system browser, a
/// loopback redirect on 127.0.0.1, no password ever typed into Pro.
/// </summary>
public sealed class OAuthClient
{
    public const string ClientId = "arcgis-pro-addin";
    public static readonly string[] Scopes = { "openid", "profile", "email", "offline_access" };

    private readonly HttpClient _http;
    private readonly PortalInfo _info;
    private readonly Func<DateTimeOffset> _now;
    private (string Authorize, string Token)? _endpoints;

    public OAuthClient(HttpClient http, PortalInfo info, Func<DateTimeOffset>? now = null)
    {
        _http = http;
        _info = info;
        _now = now ?? (() => DateTimeOffset.UtcNow);
    }

    private async Task<(string Authorize, string Token)> EndpointsAsync(CancellationToken ct)
    {
        if (_endpoints is { } e) return e;
        var json = await _http.GetStringAsync($"{_info.OidcIssuer}/.well-known/openid-configuration", ct).ConfigureAwait(false);
        using var doc = JsonDocument.Parse(json);
        var r = doc.RootElement;
        var a = r.GetProperty("authorization_endpoint").GetString();
        var t = r.GetProperty("token_endpoint").GetString();
        if (string.IsNullOrEmpty(a) || string.IsNullOrEmpty(t)) throw new PortalException("The sign-in service is incomplete.");
        return (_endpoints = (a, t)).Value;
    }

    public static string BuildAuthorizeUrl(string authorizeEndpoint, string redirectUri, string state, PkceChallenge pkce)
    {
        var q = new (string, string)[]
        {
            ("response_type", "code"), ("client_id", ClientId), ("redirect_uri", redirectUri),
            ("scope", string.Join(' ', Scopes)), ("state", state),
            ("code_challenge", pkce.Challenge), ("code_challenge_method", PkceChallenge.Method),
        };
        var sep = authorizeEndpoint.Contains('?') ? '&' : '?';
        return authorizeEndpoint + sep + string.Join('&', q.Select(p => $"{Uri.EscapeDataString(p.Item1)}={Uri.EscapeDataString(p.Item2)}"));
    }

    /// <summary>Open the browser (via <paramref name="openBrowser"/>), wait for the redirect, exchange the code.</summary>
    public async Task<TokenSet> SignInAsync(Action<string> openBrowser, TimeSpan timeout, CancellationToken ct = default)
    {
        var (authorize, token) = await EndpointsAsync(ct).ConfigureAwait(false);
        var pkce = PkceChallenge.Generate();
        var state = PkceChallenge.B64Url(System.Security.Cryptography.RandomNumberGenerator.GetBytes(24));
        using var listener = LoopbackListener.Start();
        openBrowser(BuildAuthorizeUrl(authorize, listener.RedirectUri, state, pkce));
        var code = await listener.WaitForCodeAsync(state, timeout, ct).ConfigureAwait(false);
        return await PostTokenAsync(token, new()
        {
            ["grant_type"] = "authorization_code", ["client_id"] = ClientId, ["code"] = code,
            ["code_verifier"] = pkce.Verifier, ["redirect_uri"] = listener.RedirectUri,
        }, ct).ConfigureAwait(false);
    }

    public async Task<TokenSet> RefreshAsync(TokenSet current, CancellationToken ct = default)
    {
        if (string.IsNullOrEmpty(current.RefreshToken)) throw new PortalException("Your sign-in has expired. Sign in again.");
        var (_, token) = await EndpointsAsync(ct).ConfigureAwait(false);
        return await PostTokenAsync(token, new()
        {
            ["grant_type"] = "refresh_token", ["client_id"] = ClientId, ["refresh_token"] = current.RefreshToken!,
        }, ct).ConfigureAwait(false);
    }

    private async Task<TokenSet> PostTokenAsync(string endpoint, Dictionary<string, string> form, CancellationToken ct)
    {
        using var res = await _http.PostAsync(endpoint, new FormUrlEncodedContent(form), ct).ConfigureAwait(false);
        var body = await res.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode)
            throw new PortalException(res.StatusCode == HttpStatusCode.BadRequest
                ? "Sign-in was refused or has expired. Sign in again."
                : $"The sign-in service answered HTTP {(int)res.StatusCode}.", (int)res.StatusCode);
        return TokenSet.FromTokenResponse(body, _now());
    }
}

/// <summary>One-shot HTTP listener on 127.0.0.1 that catches the OAuth redirect.</summary>
public sealed class LoopbackListener : IDisposable
{
    private readonly HttpListener _l = new();
    public string RedirectUri { get; }

    private LoopbackListener(int port)
    {
        RedirectUri = $"http://127.0.0.1:{port}/callback";
        _l.Prefixes.Add($"http://127.0.0.1:{port}/");
    }

    public static LoopbackListener Start()
    {
        // Pick a free port, retrying if another program grabs it first.
        for (var i = 0; i < 8; i++)
        {
            var probe = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
            probe.Start();
            var port = ((IPEndPoint)probe.LocalEndpoint).Port;
            probe.Stop();
            var l = new LoopbackListener(port);
            try { l._l.Start(); return l; }
            catch (HttpListenerException) { l.Dispose(); }
        }
        throw new PortalException("Could not open a local port to finish signing in.");
    }

    public async Task<string> WaitForCodeAsync(string expectedState, TimeSpan timeout, CancellationToken ct)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(timeout);
        using var reg = cts.Token.Register(() => { try { _l.Stop(); } catch { /* already closed */ } });
        while (true)
        {
            HttpListenerContext ctx;
            try { ctx = await _l.GetContextAsync().ConfigureAwait(false); }
            catch (Exception) when (cts.IsCancellationRequested)
            {
                ct.ThrowIfCancellationRequested();
                throw new PortalException("Sign-in timed out. Try again.");
            }
            var url = ctx.Request.Url!;
            if (url.AbsolutePath != "/callback") { Respond(ctx, 404, "Not found."); continue; }
            var q = ParseQuery(url.Query);
            if (q.TryGetValue("error", out var err))
            {
                Respond(ctx, 400, "Sign-in was not completed. You can close this tab.");
                throw new PortalException($"Sign-in failed: {q.GetValueOrDefault("error_description") ?? err}");
            }
            if (!q.TryGetValue("state", out var st) || st != expectedState || !q.TryGetValue("code", out var code) || code.Length == 0)
            {
                Respond(ctx, 400, "This sign-in link is not valid. Close this tab and try again from ArcGIS Pro.");
                continue;
            }
            Respond(ctx, 200, "You are signed in. You can close this tab and go back to ArcGIS Pro.");
            return code;
        }
    }

    public static Dictionary<string, string> ParseQuery(string query)
    {
        var d = new Dictionary<string, string>();
        foreach (var part in query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var i = part.IndexOf('=');
            var k = Uri.UnescapeDataString((i < 0 ? part : part[..i]).Replace('+', ' '));
            var v = i < 0 ? "" : Uri.UnescapeDataString(part[(i + 1)..].Replace('+', ' '));
            d[k] = v;
        }
        return d;
    }

    private static void Respond(HttpListenerContext ctx, int status, string message)
    {
        var html = $"<!doctype html><meta charset=utf-8><title>GratisGIS</title><body style=\"font-family:sans-serif;margin:3em\"><p>{WebUtility.HtmlEncode(message)}</p>";
        var bytes = Encoding.UTF8.GetBytes(html);
        ctx.Response.StatusCode = status;
        ctx.Response.ContentType = "text/html; charset=utf-8";
        ctx.Response.ContentLength64 = bytes.Length;
        ctx.Response.OutputStream.Write(bytes);
        ctx.Response.Close();
    }

    public void Dispose() { try { _l.Close(); } catch { /* ignore */ } }
}
