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
    private readonly Action<string> _log;
    private (string Authorize, string Token)? _endpoints;
    private string? _revocation;

    /// <param name="log">Receives one plain line per sign-in step. Never given a token, a code or a state value.</param>
    public OAuthClient(HttpClient http, PortalInfo info, Func<DateTimeOffset>? now = null, Action<string>? log = null)
    {
        _http = http;
        _info = info;
        _now = now ?? (() => DateTimeOffset.UtcNow);
        _log = log ?? (_ => { });
    }

    /// <summary>"10 minutes", "1 minute", "30 seconds": how long a wait was, for a message a person reads.</summary>
    public static string Describe(TimeSpan t) =>
        t.TotalSeconds < 90 ? $"{Math.Max(1, (int)Math.Round(t.TotalSeconds))} seconds"
        : Math.Round(t.TotalMinutes) == 1 ? "1 minute" : $"{(int)Math.Round(t.TotalMinutes)} minutes";

    /// <summary>What the token service said, as "error: description" (either part may be missing). Empty when the body is not the usual JSON error.</summary>
    public static string ReadTokenError(string body, out string? error)
    {
        error = null;
        try
        {
            using var doc = JsonDocument.Parse(body);
            var r = doc.RootElement;
            if (r.ValueKind != JsonValueKind.Object) return "";
            error = r.TryGetProperty("error", out var e) && e.ValueKind == JsonValueKind.String ? e.GetString() : null;
            var d = r.TryGetProperty("error_description", out var ed) && ed.ValueKind == JsonValueKind.String ? ed.GetString() : null;
            return string.Join(": ", new[] { error, d }.Where(x => !string.IsNullOrEmpty(x)));
        }
        catch (JsonException) { return ""; }
    }

    private async Task<(string Authorize, string Token)> EndpointsAsync(CancellationToken ct)
    {
        if (_endpoints is { } e) return e;
        var json = await _http.GetStringAsync($"{_info.OidcIssuer}/.well-known/openid-configuration", ct).ConfigureAwait(false);
        using var doc = JsonDocument.Parse(json);
        var r = doc.RootElement;
        var a = r.GetProperty("authorization_endpoint").GetString();
        var t = r.GetProperty("token_endpoint").GetString();
        _revocation = r.TryGetProperty("revocation_endpoint", out var rv) ? rv.GetString() : null;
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
        var started = _now();
        _log($"Sign-in started. Waiting up to {Describe(timeout)} for the browser to come back.");
        openBrowser(BuildAuthorizeUrl(authorize, listener.RedirectUri, state, pkce));
        string code;
        try { code = await listener.WaitForCodeAsync(state, timeout, ct, _log).ConfigureAwait(false); }
        catch (OperationCanceledException) { _log($"Sign-in cancelled after {(_now() - started).TotalSeconds:0} s."); throw; }
        catch (PortalException ex) { _log($"Sign-in ended after {(_now() - started).TotalSeconds:0} s: {ex.Message}"); throw; }
        _log($"The browser came back after {(_now() - started).TotalSeconds:0} s. Exchanging the code.");
        var exchangeStarted = _now();
        try
        {
            var tokens = await PostTokenAsync(token, new()
            {
                ["grant_type"] = "authorization_code", ["client_id"] = ClientId, ["code"] = code,
                ["code_verifier"] = pkce.Verifier, ["redirect_uri"] = listener.RedirectUri,
            }, false, ct).ConfigureAwait(false);
            _log($"Signed in. The exchange took {(_now() - exchangeStarted).TotalSeconds:0.0} s.");
            return tokens;
        }
        catch (PortalException ex)
        {
            _log($"The code exchange failed after {(_now() - exchangeStarted).TotalSeconds:0.0} s: {ex.Message}");
            throw;
        }
    }

    /// <summary>End the sign-in on the server too, so the saved refresh token stops working. Best effort.</summary>
    public async Task RevokeAsync(TokenSet tokens, CancellationToken ct = default)
    {
        if (string.IsNullOrEmpty(tokens.RefreshToken)) return;
        try
        {
            await EndpointsAsync(ct).ConfigureAwait(false);
            if (string.IsNullOrEmpty(_revocation)) return;
            using var res = await _http.PostAsync(_revocation, new FormUrlEncodedContent(new Dictionary<string, string>
            {
                ["client_id"] = ClientId, ["token"] = tokens.RefreshToken!, ["token_type_hint"] = "refresh_token",
            }), ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is HttpRequestException or PortalException or OperationCanceledException) { /* it expires on its own */ }
    }

    public async Task<TokenSet> RefreshAsync(TokenSet current, CancellationToken ct = default)
    {
        if (string.IsNullOrEmpty(current.RefreshToken)) throw new PortalException("Your sign-in has expired. Sign in again.");
        var (_, token) = await EndpointsAsync(ct).ConfigureAwait(false);
        try
        {
            return await PostTokenAsync(token, new()
            {
                ["grant_type"] = "refresh_token", ["client_id"] = ClientId, ["refresh_token"] = current.RefreshToken!,
            }, true, ct).ConfigureAwait(false);
        }
        catch (PortalException ex) { _log($"Refreshing the sign-in failed: {ex.Message}"); throw; }
    }

    private async Task<TokenSet> PostTokenAsync(string endpoint, Dictionary<string, string> form, bool refreshing, CancellationToken ct)
    {
        using var res = await _http.PostAsync(endpoint, new FormUrlEncodedContent(form), ct).ConfigureAwait(false);
        var body = await res.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode)
        {
            var said = ReadTokenError(body, out var error);
            if (res.StatusCode != HttpStatusCode.BadRequest)
                throw new PortalException($"The sign-in service answered HTTP {(int)res.StatusCode}.{(said.Length > 0 ? " It said: " + said : "")}", (int)res.StatusCode);
            if (refreshing) throw new PortalException("Your sign-in has expired. Sign in again.", 400);
            // The browser did come back, so this is not a timeout: the portal turned the code down. Say what it said.
            throw new PortalException(error == "invalid_grant"
                ? $"The portal turned down the sign-in code ({(said.Length > 0 ? said : "invalid_grant")}). It may have run out or been used already. Press Sign in to try again."
                : $"The portal refused the sign-in{(said.Length > 0 ? " (" + said + ")" : "")}. Press Sign in to try again.", 400);
        }
        return TokenSet.FromTokenResponse(body, _now());
    }
}

/// <summary>
/// One-shot listener on 127.0.0.1 that catches the OAuth redirect. A raw socket rather than
/// HttpListener, which goes through http.sys and can be refused to non-admin users on Windows.
/// </summary>
public sealed class LoopbackListener : IDisposable
{
    private readonly System.Net.Sockets.TcpListener _l;
    public string RedirectUri { get; }

    private LoopbackListener(System.Net.Sockets.TcpListener l, int port)
    {
        _l = l;
        RedirectUri = $"http://127.0.0.1:{port}/callback";
    }

    public static LoopbackListener Start()
    {
        var l = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        try { l.Start(); }
        catch (System.Net.Sockets.SocketException ex) { throw new PortalException("Could not open a local port to finish signing in.", null, ex); }
        return new LoopbackListener(l, ((IPEndPoint)l.LocalEndpoint).Port);
    }

    public async Task<string> WaitForCodeAsync(string expectedState, TimeSpan timeout, CancellationToken ct, Action<string>? log = null)
    {
        log ??= _ => { };
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(timeout);
        while (true)
        {
            System.Net.Sockets.TcpClient client;
            try { client = await _l.AcceptTcpClientAsync(cts.Token).ConfigureAwait(false); }
            catch (OperationCanceledException)
            {
                ct.ThrowIfCancellationRequested();
                throw new PortalException($"Sign-in timed out: the browser did not come back within {OAuthClient.Describe(timeout)}. Press Sign in to try again.");
            }
            using (client)
            {
                var target = await ReadRequestTargetAsync(client, cts.Token).ConfigureAwait(false);
                if (target is null) continue;
                var qm = target.IndexOf('?');
                var path = qm < 0 ? target : target[..qm];
                if (path != "/callback") { log($"Ignored a request for {path}."); Respond(client, 404, "Not found."); continue; }
                var q = ParseQuery(qm < 0 ? "" : target[qm..]);
                // Anything without our state is not from the sign-in we started, error or not.
                if (!q.TryGetValue("state", out var st) || st != expectedState)
                {
                    log("Ignored a callback that was not from this sign-in (wrong or missing state).");
                    Respond(client, 400, "This sign-in link is not valid. Close this tab and try again from ArcGIS Pro.");
                    continue;
                }
                if (q.TryGetValue("error", out var err))
                {
                    log($"The browser came back with an error: {err}.");
                    Respond(client, 400, "Sign-in was not completed. You can close this tab.");
                    throw new PortalException($"Sign-in failed: {q.GetValueOrDefault("error_description") ?? err}");
                }
                if (!q.TryGetValue("code", out var code) || code.Length == 0)
                {
                    Respond(client, 400, "This sign-in link is not valid. Close this tab and try again from ArcGIS Pro.");
                    continue;
                }
                log("The callback carried a code. Answering the browser.");
                Respond(client, 200, "You are signed in. You can close this tab and go back to ArcGIS Pro.");
                return code;
            }
        }
    }

    /// <summary>The request target from the first line, e.g. "/callback?code=..". Null for anything that is not a GET.</summary>
    private static async Task<string?> ReadRequestTargetAsync(System.Net.Sockets.TcpClient client, CancellationToken ct)
    {
        try
        {
            var stream = client.GetStream();
            var buf = new byte[8192];
            var len = 0;
            using var read = CancellationTokenSource.CreateLinkedTokenSource(ct);
            read.CancelAfter(TimeSpan.FromSeconds(5)); // a browser's speculative connection may send nothing
            while (len < buf.Length)
            {
                var n = await stream.ReadAsync(buf.AsMemory(len), read.Token).ConfigureAwait(false);
                if (n == 0) break;
                len += n;
                if (Array.IndexOf(buf, (byte)'\n', 0, len) >= 0) break;
            }
            var line = Encoding.ASCII.GetString(buf, 0, len).Split('\n')[0].TrimEnd('\r');
            var parts = line.Split(' ');
            return parts.Length >= 2 && parts[0] == "GET" ? parts[1] : null;
        }
        catch (Exception ex) when (ex is IOException or OperationCanceledException or System.Net.Sockets.SocketException) { return null; }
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

    private static void Respond(System.Net.Sockets.TcpClient client, int status, string message)
    {
        var html = $"<!doctype html><meta charset=utf-8><title>GratisGIS</title><body style=\"font-family:sans-serif;margin:3em\"><p>{WebUtility.HtmlEncode(message)}</p>";
        var body = Encoding.UTF8.GetBytes(html);
        var head = Encoding.ASCII.GetBytes($"HTTP/1.1 {status} {(status == 200 ? "OK" : "Error")}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {body.Length}\r\nConnection: close\r\n\r\n");
        try
        {
            var s = client.GetStream();
            s.Write(head); s.Write(body); s.Flush();
        }
        catch (Exception ex) when (ex is IOException or ObjectDisposedException) { /* the browser went away */ }
    }

    public void Dispose() { try { _l.Stop(); } catch { /* ignore */ } }
}
