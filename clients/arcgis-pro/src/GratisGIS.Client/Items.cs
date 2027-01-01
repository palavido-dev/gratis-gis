// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client;

public sealed record ItemSummary(string Id, string Type, string Title, string? Summary, string Access, string? OwnerName, string? ThumbnailUrl, DateTimeOffset? UpdatedAt)
{
    public bool IsDataLayer => Type == "data_layer";
    public bool IsMap => Type == "map";

    public static ItemSummary FromJson(JsonElement e)
    {
        string? S(string n) => e.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        var id = S("id") ?? throw new FormatException("An item had no id.");
        string? owner = null;
        if (e.TryGetProperty("owner", out var o) && o.ValueKind == JsonValueKind.Object)
            owner = (o.TryGetProperty("fullName", out var fn) && fn.ValueKind == JsonValueKind.String ? fn.GetString() : null)
                    ?? (o.TryGetProperty("username", out var un) && un.ValueKind == JsonValueKind.String ? un.GetString() : null);
        DateTimeOffset? upd = DateTimeOffset.TryParse(S("updatedAt"), out var d) ? d : null;
        return new ItemSummary(id, S("type") ?? "", S("title") ?? id, S("summary") ?? S("description"), S("access") ?? "private", owner, S("thumbnailUrl"), upd);
    }
}

public sealed record ItemPage(IReadOnlyList<ItemSummary> Items, string? NextCursor)
{
    /// <summary>True when the portal stopped at its own cap before any filter here, so a short list may not be the whole list.</summary>
    public bool Capped { get; init; }
}

/// <summary>The catalog: browse and search what the signed-in person can see.</summary>
public sealed class ItemsApi
{
    private readonly PortalClient _c;
    public ItemsApi(PortalClient c) => _c = c;

    public async Task<ItemPage> ListAsync(string? query = null, IEnumerable<string>? types = null, string? ownerId = null,
        string? access = null, int limit = 50, string? cursor = null, CancellationToken ct = default, string? groupId = null)
    {
        var q = new List<KeyValuePair<string, string>> { new("limit", limit.ToString()) };
        if (!string.IsNullOrWhiteSpace(query)) q.Add(new("q", query!.Trim()));
        var typeList = types?.ToList();
        if (typeList is { Count: > 0 }) q.Add(new("type", string.Join(",", typeList)));
        if (!string.IsNullOrEmpty(ownerId)) q.Add(new("ownerId", ownerId!));
        if (!string.IsNullOrEmpty(access)) q.Add(new("access", access!));
        if (!string.IsNullOrEmpty(groupId)) q.Add(new("sharedWithGroupId", groupId!));
        // The portal pages by offset and answers a bare array, so the "cursor" the add-in keeps is the offset of the next page.
        var offset = int.TryParse(cursor, out var o) && o > 0 ? o : 0;
        if (offset > 0) q.Add(new("offset", offset.ToString()));
        else if (!string.IsNullOrEmpty(cursor) && !int.TryParse(cursor, out _)) q.Add(new("cursor", cursor!));
        var body = await _c.JsonAsync(HttpMethod.Get, "/items", null, q, ct).ConfigureAwait(false);
        // The portal sends a bare array or a paged object.
        if (body.ValueKind == JsonValueKind.Array)
        {
            var all = body.EnumerateArray().Select(ItemSummary.FromJson).ToList();
            // A full page may have more behind it. An empty last page is then the end, and says so.
            return new ItemPage(all, all.Count >= limit ? (offset + all.Count).ToString() : null);
        }
        var rows = body.TryGetProperty("items", out var arr) && arr.ValueKind == JsonValueKind.Array ? arr.EnumerateArray().Select(ItemSummary.FromJson).ToList() : new();
        var next = body.TryGetProperty("nextCursor", out var nc) && nc.ValueKind == JsonValueKind.String ? nc.GetString() : null;
        return new ItemPage(rows, next);
    }

    /// <summary>
    /// What other people shared with this person, directly or through a group (the portal's own list, at most 200, newest first).
    /// The portal sends titles and types only, so the text and type filters are applied here.
    /// </summary>
    public async Task<ItemPage> SharedWithMeAsync(string? query, IReadOnlyCollection<string>? types, CancellationToken ct = default)
    {
        var body = await _c.JsonAsync(HttpMethod.Get, "/items/shared-with-me", null, null, ct).ConfigureAwait(false);
        if (body.ValueKind != JsonValueKind.Array) return new ItemPage(Array.Empty<ItemSummary>(), null);
        var q = query?.Trim();
        var raw = body.EnumerateArray().Select(ItemSummary.FromJson).ToList();
        var kept = raw
            .Where(i => types is null || types.Count == 0 || types.Contains(i.Type))
            .Where(i => string.IsNullOrEmpty(q) || i.Title.Contains(q, StringComparison.OrdinalIgnoreCase) || (i.Summary ?? "").Contains(q, StringComparison.OrdinalIgnoreCase))
            .ToList();
        return new ItemPage(kept, null) { Capped = raw.Count >= SharedWithMeCap };
    }

    /// <summary>The most rows the portal's shared-with-me list sends.</summary>
    public const int SharedWithMeCap = 200;

    public async Task<JsonElement> GetAsync(string itemId, CancellationToken ct = default) =>
        await _c.JsonAsync(HttpMethod.Get, $"/items/{itemId}", null, null, ct).ConfigureAwait(false);

    public async Task<ItemSummary> CreateAsync(string type, string title, object data, string? description, string access = "private", CancellationToken ct = default)
    {
        var body = new Dictionary<string, object?> { ["type"] = type, ["title"] = title, ["data"] = data, ["access"] = access };
        if (description is not null) body["description"] = description;
        return ItemSummary.FromJson(await _c.JsonAsync(HttpMethod.Post, "/items", body, null, ct).ConfigureAwait(false));
    }

    public async Task DeleteAsync(string itemId, CancellationToken ct = default) =>
        await _c.JsonAsync(HttpMethod.Delete, $"/items/{itemId}", null, null, ct).ConfigureAwait(false);

    public async Task ShareWithGroupAsync(string itemId, string groupId, string permission = "view", CancellationToken ct = default) =>
        await _c.JsonAsync(HttpMethod.Post, $"/items/{itemId}/share",
            new { principalType = "group", principalId = groupId, permission }, null, ct).ConfigureAwait(false);

    public async Task SetAccessAsync(string itemId, string access, CancellationToken ct = default) =>
        await _c.JsonAsync(new HttpMethod("PATCH"), $"/items/{itemId}", new { access }, null, ct).ConfigureAwait(false);
}
