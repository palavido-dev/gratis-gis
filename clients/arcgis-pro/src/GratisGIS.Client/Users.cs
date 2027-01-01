// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client;

/// <summary>Who the signed-in person is. (The add-in does not mint keys: Pro signs in to layers itself.)</summary>
public sealed class UsersApi
{
    private readonly PortalClient _c;
    public UsersApi(PortalClient c) => _c = c;

    /// <summary>The groups the person belongs to (their ids), as the portal lists them on the person's own record.</summary>
    public async Task<IReadOnlyList<string>> GroupIdsAsync(CancellationToken ct = default)
    {
        var r = await _c.JsonAsync(HttpMethod.Get, "/users/me", null, null, ct).ConfigureAwait(false);
        if (!r.TryGetProperty("groupIds", out var g) || g.ValueKind != JsonValueKind.Array) return Array.Empty<string>();
        return g.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString()!).ToList();
    }

    public async Task<(string Id, string Username)> MeAsync(CancellationToken ct = default)
    {
        var r = await _c.JsonAsync(HttpMethod.Get, "/users/me", null, null, ct).ConfigureAwait(false);
        string S(string n) => r.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString()! : "";
        return (S("id"), S("username").Length > 0 ? S("username") : S("email"));
    }
}

public sealed record GroupSummary(string Id, string Title);

/// <summary>The groups the signed-in person belongs to. Read only.</summary>
public sealed class GroupsApi
{
    private readonly PortalClient _c;
    public GroupsApi(PortalClient c) => _c = c;

    /// <summary>
    /// The groups the person belongs to, by title. The portal's group list also holds organization and public groups the person is not in, so it is
    /// cut down to the ids on the person's own record. A group that cannot be matched to a name is left out, never shown under a made-up name.
    /// </summary>
    public async Task<IReadOnlyList<GroupSummary>> MineAsync(CancellationToken ct = default)
    {
        var mine = (await new UsersApi(_c).GroupIdsAsync(ct).ConfigureAwait(false)).ToHashSet(StringComparer.OrdinalIgnoreCase);
        if (mine.Count == 0) return Array.Empty<GroupSummary>();
        var body = await _c.JsonAsync(HttpMethod.Get, "/groups", null, null, ct).ConfigureAwait(false);
        if (body.ValueKind != JsonValueKind.Array) return Array.Empty<GroupSummary>();
        var list = new List<GroupSummary>();
        foreach (var g in body.EnumerateArray())
        {
            var id = g.TryGetProperty("id", out var i) && i.ValueKind == JsonValueKind.String ? i.GetString() : null;
            var title = g.TryGetProperty("title", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString() : null;
            if (id is not null && !string.IsNullOrWhiteSpace(title) && mine.Contains(id)) list.Add(new GroupSummary(id, title!.Trim()));
        }
        return list.OrderBy(x => x.Title, StringComparer.CurrentCultureIgnoreCase).ToList();
    }
}
