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
    /// <summary>How long Pro waits for the browser to come back. People do take a few minutes, and the code is only used once they are back.</summary>
    public static readonly TimeSpan SignInWait = TimeSpan.FromMinutes(10);
    /// <summary>Plain text steps of each sign-in, with no token or code. Attach it to a report about signing in.</summary>
    public static readonly GratisGIS.Client.Auth.SignInLog SignInLog = new(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "GratisGIS", "ProAddIn", "signin.log"));
    private static readonly HttpClient Http = new() { Timeout = TimeSpan.FromMinutes(10) };
    private readonly DpapiTokenStore _store = new();
    private OAuthCredential? _oauth;

    public string? PortalUrl { get; private set; }
    public PortalInfo? Info { get; private set; }
    public PortalClient? Client { get; private set; }
    public string? Username { get; private set; }
    /// <summary>The key typed for the sign-in trial. Never saved, never logged; null unless the trial switch is on.</summary>
    internal string? TrialApiKey { get; private set; }
    public bool IsSignedIn => Client is not null;

    public event Action? Changed;

    /// <summary>
    /// Raise <see cref="Changed"/> on the UI thread: a resume that finishes on a pool thread must not touch the
    /// ribbon state, captions or pane properties from there. Also re-asks every button whether it can run.
    /// </summary>
    private void RaiseChanged()
    {
        void Fire() { Changed?.Invoke(); System.Windows.Input.CommandManager.InvalidateRequerySuggested(); }
        var d = ArcGIS.Desktop.Framework.FrameworkApplication.Current?.Dispatcher;
        if (d is null || d.CheckAccess()) Fire(); else d.BeginInvoke((Action)Fire);
    }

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
        var oauth = new OAuthClient(Http, info, log: SignInLog.Write);
        var tokens = await oauth.SignInAsync(u => Process.Start(new ProcessStartInfo(u) { UseShellExecute = true }), SignInWait, ct);
        var previous = new[] { PortalUrl, LastPortalUrl }; // read before attaching: attaching replaces both
        _store.Save(url, tokens);
        try { await AttachAsync(url, info, new OAuthCredential(oauth, _store, url, tokens), ct); }
        catch { _store.Clear(url); throw; } // the portal refused a token it was just given: do not keep it
        ForgetPreviousPortal(url, previous); // only once this portal has accepted the sign-in
    }

    /// <summary>Quietly pick up a saved sign-in. False when there is none or it has expired.</summary>
    public Task<bool> TryResumeAsync(string portalUrl, CancellationToken ct = default)
    {
        // The module and the pane can both ask at startup; share one attempt.
        lock (_resumeLock)
        {
            // One attempt per portal address: a second portal asked for meanwhile must not get the first one's answer.
            if (_resume is { IsCompleted: false } && string.Equals(_resumeUrl, portalUrl, StringComparison.OrdinalIgnoreCase)) return _resume;
            _resumeUrl = portalUrl;
            return _resume = ResumeCoreAsync(portalUrl, ct);
        }
    }
    private readonly object _resumeLock = new();
    private Task<bool>? _resume;
    private string? _resumeUrl;

    private async Task<bool> ResumeCoreAsync(string portalUrl, CancellationToken ct)
    {
        PortalInfo info; string url;
        try { (info, url) = await PortalDiscovery.DiscoverAsync(Http, portalUrl, ct); }
        catch (PortalException) { return false; }
        var cred = new OAuthCredential(new OAuthClient(Http, info, log: SignInLog.Write), _store, url);
        if (!cred.HasSession) return false;
        try { await AttachAsync(url, info, cred, ct); return true; }
        catch (PortalException ex)
        {
            // A saved sign-in the portal refuses is of no use; forget it so Pro does not retry it every start.
            // 401: the portal refused the token. 400: the sign-in service refused the refresh (invalid_grant).
            if (ex.StatusCode is 401 or 400) _store.Clear(url);
            return false;
        }
    }

    public async Task SignInWithApiKeyAsync(string portalInput, string apiKey, CancellationToken ct = default)
    {
        var (info, url) = await PortalDiscovery.DiscoverAsync(Http, portalInput, ct);
        var previous = new[] { PortalUrl, LastPortalUrl };
        await AttachAsync(url, info, new ApiKeyCredential(apiKey), ct);
        TrialApiKey = SignInTrial.Enabled ? apiKey.Trim() : null; // memory only, and only while the trial switch is on
        ForgetPreviousPortal(url, previous); // only once this portal has accepted the key
        await DropSavedBrowserSignInAsync(url, info); // otherwise the next Pro start resumes the old browser sign-in
    }

    /// <summary>End and forget any saved browser sign-in for this portal. Best effort on the server side.</summary>
    private async Task DropSavedBrowserSignInAsync(string url, PortalInfo info)
    {
        var saved = _store.Load(url);
        _store.Clear(url); // gone from this computer before we ask the server, which may not answer
        if (saved is null) return;
        using var cts = new CancellationTokenSource(OAuthCredential.RevokeLimit);
        await new OAuthClient(Http, info).RevokeAsync(saved, cts.Token);
    }

    /// <summary>
    /// Another portal is being signed in to: the browser sign-in saved for the one before it must not stay on disk.
    /// The saved file is removed at once; ending it on that portal's server is tried in the background, and may fail.
    /// </summary>
    private void ForgetPreviousPortal(string newUrl, IEnumerable<string?> previous)
    {
        foreach (var old in previous.Where(u => !string.IsNullOrEmpty(u)).Distinct(StringComparer.OrdinalIgnoreCase))
        {
            if (string.Equals(old, newUrl, StringComparison.OrdinalIgnoreCase)) continue;
            var saved = _store.Load(old!);
            _store.Clear(old!);
            if (saved is null) continue;
            var oldUrl = old!;
            _ = Task.Run(async () =>
            {
                try
                {
                    using var cts = new CancellationTokenSource(OAuthCredential.RevokeLimit);
                    var (info, _) = await PortalDiscovery.DiscoverAsync(Http, oldUrl, cts.Token);
                    await new OAuthClient(Http, info).RevokeAsync(saved, cts.Token);
                }
                catch (Exception) { /* it expires on its own; the file is already gone */ }
            });
        }
    }

    private async Task AttachAsync(string url, PortalInfo info, ICredentialProvider cred, CancellationToken ct)
    {
        var client = new PortalClient(Http, url, info, cred);
        var me = await new UsersApi(client).MeAsync(ct); // proves the credential works
        _oauth = cred as OAuthCredential;
        PortalUrl = url; Info = info; Client = client; Username = me.Username;
        LastPortalUrl = url;
        RaiseChanged();
    }

    public async Task SignOutAsync()
    {
        var url = PortalUrl; var info = Info; var oauth = _oauth;
        var saved = url is null ? null : _store.Load(url); // kept to end it on the server below
        // The person is signed out the moment they click: saved sign-in removed, state cleared, buttons updated.
        // Ending the sign-in on the server comes after, for at most 10 seconds, and may fail without mattering.
        if (url is not null) _store.Clear(url);
        _oauth = null;
        Client = null; Info = null; Username = null; PortalUrl = null; TrialApiKey = null;
        RaiseChanged();
        if (oauth is not null) await oauth.SignOutAsync();
        // Whatever kind of sign-in was active, no saved browser sign-in may survive a sign-out (it is already gone from disk).
        if (saved is not null && info is not null)
        {
            using var cts = new CancellationTokenSource(OAuthCredential.RevokeLimit);
            await new OAuthClient(Http, info).RevokeAsync(saved, cts.Token);
        }
    }
}


/// <summary>
/// Sign-in trial switch (off in every normal build). It is on only when the Windows environment variable
/// GRATIS_SIGNIN_TRIAL is 1. It exists to answer, in Pro, whether handing the user name and key to Pro in code
/// avoids the Server Login box, and where Pro keeps them afterwards. Nothing here is a feature.
/// </summary>
internal static class SignInTrial
{
    public static bool Enabled => Environment.GetEnvironmentVariable("GRATIS_SIGNIN_TRIAL") == "1";
}
