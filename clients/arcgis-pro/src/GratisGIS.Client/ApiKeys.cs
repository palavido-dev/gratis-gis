// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client;

public sealed record CreatedApiKey(string Id, string Token, string Name);

/// <summary>
/// Personal API keys. The add-in mints one at sign-in so layers added to
/// a Pro map can authenticate to the FeatureServer, and revokes it at sign-out.
/// The portal refuses to let a key mint a key, so this works on the browser session only.
/// </summary>
public sealed class ApiKeysApi
{
    private readonly PortalClient _c;
    public ApiKeysApi(PortalClient c) => _c = c;

    public async Task<CreatedApiKey> CreateAsync(string name, bool readOnly, int? expiresInDays, CancellationToken ct = default)
    {
        var body = new Dictionary<string, object> { ["name"] = name, ["readOnly"] = readOnly };
        if (expiresInDays is { } d) body["expiresInDays"] = d;
        var r = await _c.JsonAsync(HttpMethod.Post, "/users/me/api-keys", body, null, ct).ConfigureAwait(false);
        return new CreatedApiKey(r.GetProperty("id").GetString()!, r.GetProperty("token").GetString()!, name);
    }

    public async Task RevokeAsync(string keyId, CancellationToken ct = default) =>
        await _c.JsonAsync(HttpMethod.Delete, $"/users/me/api-keys/{keyId}", null, null, ct).ConfigureAwait(false);

    public async Task<(string Id, string Username)> MeAsync(CancellationToken ct = default)
    {
        var r = await _c.JsonAsync(HttpMethod.Get, "/users/me", null, null, ct).ConfigureAwait(false);
        string S(string n) => r.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString()! : "";
        return (S("id"), S("username").Length > 0 ? S("username") : S("email"));
    }
}
