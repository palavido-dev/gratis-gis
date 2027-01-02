// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client.Auth;

/// <summary>What a sign-in leaves behind. Stored encrypted by the add-in.</summary>
public sealed record TokenSet(string AccessToken, string? RefreshToken, DateTimeOffset AccessExpiresAt, DateTimeOffset? RefreshExpiresAt)
{
    /// <summary>True when the access token needs replacing (60 s of slack).</summary>
    public bool AccessIsStale(DateTimeOffset now) => now >= AccessExpiresAt - TimeSpan.FromSeconds(60);

    public bool CanRefresh(DateTimeOffset now) =>
        !string.IsNullOrEmpty(RefreshToken) && (RefreshExpiresAt is null || now < RefreshExpiresAt);

    public static TokenSet FromTokenResponse(string json, DateTimeOffset now)
    {
        using var doc = JsonDocument.Parse(json);
        var r = doc.RootElement;
        if (!r.TryGetProperty("access_token", out var at) || at.GetString() is not { Length: > 0 } access)
            throw new PortalException("The sign-in answer had no access token.");
        var expires = r.TryGetProperty("expires_in", out var ei) && ei.TryGetInt32(out var s) ? s : 300;
        string? refresh = r.TryGetProperty("refresh_token", out var rt) ? rt.GetString() : null;
        DateTimeOffset? refreshExp = r.TryGetProperty("refresh_expires_in", out var rei) && rei.TryGetInt32(out var rs) && rs > 0
            ? now.AddSeconds(rs) : null;
        return new TokenSet(access, refresh, now.AddSeconds(expires), refreshExp);
    }
}

/// <summary>Where tokens live between sessions. The add-in backs this with Windows DPAPI.</summary>
public interface ITokenStore
{
    TokenSet? Load(string portalUrl);
    void Save(string portalUrl, TokenSet tokens);
    void Clear(string portalUrl);
}

public sealed class MemoryTokenStore : ITokenStore
{
    private readonly Dictionary<string, TokenSet> _m = new();
    public TokenSet? Load(string portalUrl) => _m.GetValueOrDefault(portalUrl);
    public void Save(string portalUrl, TokenSet tokens) => _m[portalUrl] = tokens;
    public void Clear(string portalUrl) => _m.Remove(portalUrl);
}
