// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client;

/// <summary>Who the signed-in person is. (The add-in does not mint keys: Pro signs in to layers itself.)</summary>
public sealed class UsersApi
{
    private readonly PortalClient _c;
    public UsersApi(PortalClient c) => _c = c;

    public async Task<(string Id, string Username)> MeAsync(CancellationToken ct = default)
    {
        var r = await _c.JsonAsync(HttpMethod.Get, "/users/me", null, null, ct).ConfigureAwait(false);
        string S(string n) => r.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString()! : "";
        return (S("id"), S("username").Length > 0 ? S("username") : S("email"));
    }
}
