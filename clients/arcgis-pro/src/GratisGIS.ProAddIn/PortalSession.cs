// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GratisGIS.Client;
using GratisGIS.Client.Auth;

namespace GratisGIS.ProAddIn;

/// <summary>Keeps tokens on this Windows account only, encrypted with DPAPI.</summary>
internal sealed class DpapiTokenStore : ITokenStore
{
    private static string Dir => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "GratisGIS", "ProAddIn");
    private static string FileFor(string portalUrl) =>
        Path.Combine(Dir, Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(portalUrl)))[..16] + ".bin");

    public TokenSet? Load(string portalUrl)
    {
        try
        {
            var f = FileFor(portalUrl);
            if (!File.Exists(f)) return null;
            var json = Encoding.UTF8.GetString(ProtectedData.Unprotect(File.ReadAllBytes(f), null, DataProtectionScope.CurrentUser));
            return JsonSerializer.Deserialize<TokenSet>(json);
        }
        catch (Exception ex) when (ex is CryptographicException or IOException or JsonException) { return null; }
    }

    public void Save(string portalUrl, TokenSet tokens)
    {
        Directory.CreateDirectory(Dir);
        File.WriteAllBytes(FileFor(portalUrl), ProtectedData.Protect(JsonSerializer.SerializeToUtf8Bytes(tokens), null, DataProtectionScope.CurrentUser));
    }

    public void Clear(string portalUrl)
    {
        try { File.Delete(FileFor(portalUrl)); } catch (IOException) { }
    }
}

/// <summary>
/// The signed-in portal for this Pro process: discovery, browser sign-in and
/// the portal client. Layers added to a Pro map are plain FeatureServer URLs:
/// Pro signs in to them itself (generateToken, user name and personal API key)
/// and keeps that in its own credential store, so nothing secret goes into the project.
/// </summary>
internal sealed class PortalSession
{
    private static readonly HttpClient Http = new() { Timeout = TimeSpan.FromMinutes(10) };
    private readonly DpapiTokenStore _store = new();
    private OAuthCredential? _oauth;

    public string? PortalUrl { get; private set; }
    public PortalInfo? Info { get; private set; }
    public PortalClient? Client { get; private set; }
    public string? Username { get; private set; }
    public bool IsSignedIn => Client is not null;

    public event Action? Changed;

    /// <summary>Remembered between Pro sessions in the user's own settings, not in the project.</summary>
    public static string? LastPortalUrl
    {
        get { try { var f = SettingsFile; return File.Exists(f) ? File.ReadAllText(f).Trim() : null; } catch (IOException) { return null; } }
        set { try { Directory.CreateDirectory(Path.GetDirectoryName(SettingsFile)!); File.WriteAllText(SettingsFile, value ?? ""); } catch (IOException) { } }
    }
    private static string SettingsFile => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "GratisGIS", "ProAddIn", "portal.txt");

    public async Task SignInWithBrowserAsync(string portalInput, CancellationToken ct = default)
    {
        var (info, url) = await PortalDiscovery.DiscoverAsync(Http, portalInput, ct);
        var oauth = new OAuthClient(Http, info);
        var tokens = await oauth.SignInAsync(u => Process.Start(new ProcessStartInfo(u) { UseShellExecute = true }), TimeSpan.FromMinutes(3), ct);
        _store.Save(url, tokens);
        try { await AttachAsync(url, info, new OAuthCredential(oauth, _store, url, tokens), ct); }
        catch (PortalException ex) when (ex.StatusCode == 401)
        {
            // The portal refused a token it was just given. Do not keep it, and say what will actually help:
            // signing in again cannot.
            _store.Clear(url);
            throw new PortalException(PortalException.ClientNotAllowedMessage, 401) { ClientNotAllowed = true };
        }
        catch { _store.Clear(url); throw; }
    }

    /// <summary>Quietly pick up a saved sign-in. False when there is none or it has expired.</summary>
    public async Task<bool> TryResumeAsync(string portalUrl, CancellationToken ct = default)
    {
        PortalInfo info; string url;
        try { (info, url) = await PortalDiscovery.DiscoverAsync(Http, portalUrl, ct); }
        catch (PortalException) { return false; }
        var cred = new OAuthCredential(new OAuthClient(Http, info), _store, url);
        if (!cred.HasSession) return false;
        try { await AttachAsync(url, info, cred, ct); return true; }
        catch (PortalException ex)
        {
            // A saved sign-in the portal refuses is of no use; forget it so Pro does not retry it every start.
            if (ex.StatusCode == 401) _store.Clear(url);
            return false;
        }
    }

    public async Task SignInWithApiKeyAsync(string portalInput, string apiKey, CancellationToken ct = default)
    {
        var (info, url) = await PortalDiscovery.DiscoverAsync(Http, portalInput, ct);
        await AttachAsync(url, info, new ApiKeyCredential(apiKey), ct);
    }

    private async Task AttachAsync(string url, PortalInfo info, ICredentialProvider cred, CancellationToken ct)
    {
        var client = new PortalClient(Http, url, info, cred);
        var me = await new UsersApi(client).MeAsync(ct); // proves the credential works
        _oauth = cred as OAuthCredential;
        PortalUrl = url; Info = info; Client = client; Username = me.Username;
        LastPortalUrl = url;
        Changed?.Invoke();
    }

    public async Task SignOutAsync()
    {
        if (_oauth is not null) await _oauth.SignOutAsync();
        _oauth = null;
        Client = null; Info = null; Username = null; PortalUrl = null;
        Changed?.Invoke();
    }
}
