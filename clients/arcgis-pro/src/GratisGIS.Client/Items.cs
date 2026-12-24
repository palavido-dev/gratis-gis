// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client;

public sealed record ItemSummary(string Id, string Type, string Title, string? Summary, string Access, string? OwnerName, string? ThumbnailUrl, DateTimeOffset? UpdatedAt, IReadOnlyList<string>? Tags = null)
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
        var tags = e.TryGetProperty("tags", out var t) && t.ValueKind == JsonValueKind.Array
            ? t.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString()!).ToList()
            : null;
        return new ItemSummary(id, S("type") ?? "", S("title") ?? id, S("summary") ?? S("description"), S("access") ?? "private", owner, S("thumbnailUrl"), upd, tags);
    }
}

public sealed record ItemPage(IReadOnlyList<ItemSummary> Items, string? NextCursor);

/// <summary>The catalog: browse and search what the signed-in person can see.</summary>
public sealed class ItemsApi
{
    private readonly PortalClient _c;
    public ItemsApi(PortalClient c) => _c = c;

    public async Task<ItemPage> ListAsync(string? query = null, IEnumerable<string>? types = null, string? ownerId = null,
        string? access = null, int limit = 50, string? cursor = null, CancellationToken ct = default)
    {
        var q = new List<KeyValuePair<string, string>> { new("limit", limit.ToString()) };
        if (!string.IsNullOrWhiteSpace(query)) q.Add(new("q", query!.Trim()));
        foreach (var t in types ?? Array.Empty<string>()) q.Add(new("type", t));
        if (!string.IsNullOrEmpty(ownerId)) q.Add(new("ownerId", ownerId!));
        if (!string.IsNullOrEmpty(access)) q.Add(new("access", access!));
        if (!string.IsNullOrEmpty(cursor)) q.Add(new("cursor", cursor!));
        var body = await _c.JsonAsync(HttpMethod.Get, "/items", null, q, ct).ConfigureAwait(false);
        // The portal sends a bare array or a paged object.
        if (body.ValueKind == JsonValueKind.Array) return new ItemPage(body.EnumerateArray().Select(ItemSummary.FromJson).ToList(), null);
        var rows = body.TryGetProperty("items", out var arr) && arr.ValueKind == JsonValueKind.Array ? arr.EnumerateArray().Select(ItemSummary.FromJson).ToList() : new();
        var next = body.TryGetProperty("nextCursor", out var nc) && nc.ValueKind == JsonValueKind.String ? nc.GetString() : null;
        return new ItemPage(rows, next);
    }

    public async Task<JsonElement> GetAsync(string itemId, CancellationToken ct = default) =>
        await _c.JsonAsync(HttpMethod.Get, $"/items/{itemId}", null, null, ct).ConfigureAwait(false);

    /// <summary>
    /// Data layers on the portal that carry a source tag (see <see cref="SourceKey"/>), among what the
    /// signed-in person can see. The portal's search also matches titles, so the tag is checked again here.
    /// Newest first.
    /// </summary>
    public async Task<IReadOnlyList<ItemSummary>> FindBySourceAsync(string tag, CancellationToken ct = default)
    {
        var page = await ListAsync(tag, new[] { "data_layer" }, limit: 20, ct: ct).ConfigureAwait(false);
        return page.Items
            .Where(i => i.IsDataLayer && i.Tags is { } t && t.Contains(tag, StringComparer.Ordinal))
            .OrderByDescending(i => i.UpdatedAt ?? DateTimeOffset.MinValue)
            .ToList();
    }

    public async Task<ItemSummary> CreateAsync(string type, string title, object data, string? description, string access = "private", CancellationToken ct = default, IEnumerable<string>? tags = null)
    {
        var body = new Dictionary<string, object?> { ["type"] = type, ["title"] = title, ["data"] = data, ["access"] = access };
        if (description is not null) body["description"] = description;
        if (tags is not null) body["tags"] = tags.ToList();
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
