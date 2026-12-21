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
/// The signed-in portal for this Pro process: discovery, browser sign-in,
/// the portal client, and the personal key that lets layers in a Pro map
/// talk to the FeatureServer.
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
        await AttachAsync(url, info, new OAuthCredential(oauth, _store, url, tokens), ct);
    }

    /// <summary>Quietly pick up a saved sign-in. False when there is none or it has expired.</summary>
    public async Task<bool> TryResumeAsync(string portalUrl, CancellationToken ct = default)
    {
        try
        {
            var (info, url) = await PortalDiscovery.DiscoverAsync(Http, portalUrl, ct);
            var cred = new OAuthCredential(new OAuthClient(Http, info), _store, url);
            if (!cred.HasSession) return false;
            await AttachAsync(url, info, cred, ct);
            return true;
        }
        catch (PortalException) { return false; }
    }

    public async Task SignInWithApiKeyAsync(string portalInput, string apiKey, CancellationToken ct = default)
    {
        var (info, url) = await PortalDiscovery.DiscoverAsync(Http, portalInput, ct);
        await AttachAsync(url, info, new ApiKeyCredential(apiKey), ct, keyOverride: apiKey.Trim());
    }

    private string? _layerKey;
    private string? _layerKeyId;

    private async Task AttachAsync(string url, PortalInfo info, ICredentialProvider cred, CancellationToken ct, string? keyOverride = null)
    {
        var client = new PortalClient(Http, url, info, cred);
        var me = await new ApiKeysApi(client).MeAsync(ct); // proves the credential works
        _oauth = cred as OAuthCredential;
        if (keyOverride is not null) { _layerKey = keyOverride; _layerKeyId = null; }
        PortalUrl = url; Info = info; Client = client; Username = me.Username;
        LastPortalUrl = url;
        Changed?.Invoke();
    }

    /// <summary>
    /// A token for layers added to a Pro map. A browser sign-in mints one personal key
    /// for this computer (revoked at sign-out) and trades it for a short-lived FeatureServer token.
    /// </summary>
    public async Task<string> LayerTokenAsync(CancellationToken ct = default)
    {
        if (Client is null || PortalUrl is null || Username is null) throw new PortalException("You are not signed in.");
        if (_layerKey is null)
        {
            var key = await new ApiKeysApi(Client).CreateAsync($"ArcGIS Pro on {Environment.MachineName}", readOnly: false, expiresInDays: 30, ct);
            _layerKey = key.Token; _layerKeyId = key.Id;
        }
        var (token, _) = await FeatureServer.GenerateTokenAsync(Http, PortalUrl, Username, _layerKey, 60, ct);
        return token;
    }

    public async Task SignOutAsync()
    {
        try
        {
            if (Client is not null && _layerKeyId is not null) await new ApiKeysApi(Client).RevokeAsync(_layerKeyId);
        }
        catch (PortalException) { /* it expires on its own */ }
        _oauth?.SignOut();
        _layerKey = _layerKeyId = null;
        Client = null; Info = null; Username = null; PortalUrl = null;
        Changed?.Invoke();
    }
}
