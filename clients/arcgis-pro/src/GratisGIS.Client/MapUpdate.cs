// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;
using System.Text.Json.Nodes;
using GratisGIS.Client.Publish;

namespace GratisGIS.Client;

/// <summary>A layer of the portal map that Pro does not have. Taking it out is the person's choice, never the add-in's.</summary>
public sealed record StoredLayer(string EntryId, string Title, bool FieldMark);

/// <summary>What an update will do to the portal map, worked out before anything is written.</summary>
public sealed record MapUpdatePlan(JsonObject Data, IReadOnlyList<string> Kept, IReadOnlyList<string> Added, IReadOnlyList<string> Removed, IReadOnlyList<string> MarksRemoved)
{
    public string Summary()
    {
        var lines = new List<string>();
        if (Kept.Count > 0) lines.Add($"Kept as they are on the portal (styling, pop-ups, field marks): {string.Join(", ", Kept)}.");
        if (Added.Count > 0) lines.Add($"Added at the top (not marked for field work): {string.Join(", ", Added)}.");
        if (Removed.Count > 0) lines.Add($"Taken out: {string.Join(", ", Removed)}.");
        if (MarksRemoved.Count > 0) lines.Add($"These had a field mark, so crews lose them: {string.Join(", ", MarksRemoved)}.");
        if (Kept.Count == 0 && Added.Count == 0 && Removed.Count == 0) lines.Add("Nothing in the layer list changes.");
        return string.Join("\n", lines);
    }
}

/// <summary>
/// Updating a map that is already on the portal. The portal replaces the whole map document on a save, and a layer's field mark
/// is a flag inside the layer's own entry, so the entries that stay are sent back exactly as stored. Nothing Pro cannot see is touched.
/// </summary>
public static class MapUpdate
{
    private static bool Marked(JsonNode? layer) =>
        layer?["interactions"]?["editingEnabled"] is JsonValue v && v.TryGetValue<bool>(out var b) && b;

    /// <summary>The item and layer a stored entry draws. A layer key that is missing (older maps) is empty, and then matches any layer of that item.</summary>
    private static (string Item, string Key)? Source(JsonNode? layer)
    {
        if (layer is not JsonObject o || o["source"] is not JsonObject s) return null;
        if ((string?)s["kind"] != "data-layer" || (string?)s["itemId"] is not { } item) return null;
        return (item.ToLowerInvariant(), (string?)s["layerKey"] ?? "");
    }

    private static bool Same(JsonNode? stored, MapBuilder.MapLayer pro, bool exact)
    {
        if (Source(stored) is not { } src || src.Item != pro.ItemId.ToLowerInvariant()) return false;
        return exact ? src.Key == pro.LayerKey : src.Key.Length == 0;
    }

    /// <summary>The stored entry for a Pro layer: the same item and layer first, then an entry of the same item that names no layer. Each entry is used once.</summary>
    private static JsonNode? Find(JsonArray layers, ISet<JsonNode> used, MapBuilder.MapLayer pro) =>
        layers.FirstOrDefault(l => l is not null && !used.Contains(l) && Same(l, pro, true))
        ?? layers.FirstOrDefault(l => l is not null && !used.Contains(l) && Same(l, pro, false));

    private static JsonArray StoredLayers(JsonElement stored)
    {
        if (stored.ValueKind != JsonValueKind.Object || JsonNode.Parse(stored.GetRawText()) is not JsonObject root || root["layers"] is not JsonArray)
            throw new PortalException("The map on the portal has no layer list the add-in can read, so nothing was changed.");
        return (JsonArray)root["layers"]!;
    }

    /// <summary>The data layers of the portal map that have no match in Pro's map, for the "take these out?" list. Other kinds of layer are never listed.</summary>
    public static IReadOnlyList<StoredLayer> NotInPro(JsonElement storedData, IReadOnlyList<MapBuilder.MapLayer> pro)
    {
        var layers = StoredLayers(storedData);
        var used = new HashSet<JsonNode>(ReferenceEqualityComparer.Instance);
        foreach (var p in pro) if (Find(layers, used, p) is { } hit) used.Add(hit);
        var result = new List<StoredLayer>();
        foreach (var l in layers)
        {
            if (l is null || Source(l) is null || used.Contains(l)) continue;
            result.Add(new StoredLayer((string?)l["id"] ?? "", (string?)l["title"] ?? (string?)l["id"] ?? "a layer", Marked(l)));
        }
        return result;
    }

    public static MapUpdatePlan Plan(JsonElement storedData, IReadOnlyList<MapBuilder.MapLayer> pro, double centerLng, double centerLat, double zoom, ISet<string>? removeEntryIds = null)
    {
        var layers = StoredLayers(storedData);
        var root = (JsonObject)JsonNode.Parse(storedData.GetRawText())!;
        layers = (JsonArray)root["layers"]!;
        removeEntryIds ??= new HashSet<string>();
        var taken = layers.Select(l => (string?)l?["id"]).Where(i => i is not null).Select(i => i!).ToHashSet(StringComparer.Ordinal);

        var kept = new List<string>(); var added = new List<string>(); var removed = new List<string>(); var marksRemoved = new List<string>();
        var matched = new HashSet<JsonNode>(ReferenceEqualityComparer.Instance);
        var newEntries = new List<JsonNode>();
        foreach (var p in pro)
        {
            var hit = Find(layers, matched, p);
            if (hit is not null) { matched.Add(hit); kept.Add((string?)hit["title"] ?? p.Title); continue; }
            var built = (JsonObject)JsonSerializer.SerializeToNode(MapBuilder.Build(new[] { p }, centerLng, centerLat, zoom))!["layers"]![0]!.DeepClone();
            var id = (string)built["id"]!;
            var n = 0;
            while (taken.Contains(id)) id = $"{(string)built["id"]!}-{++n}";
            built["id"] = id; taken.Add(id);
            newEntries.Add(built); added.Add(p.Title);
        }
        foreach (var l in layers.ToList())
        {
            if (l is null) continue;
            var id = (string?)l["id"];
            if (id is null || !removeEntryIds.Contains(id) || Source(l) is null || matched.Contains(l)) continue;
            var title = (string?)l["title"] ?? id;
            removed.Add(title);
            if (Marked(l)) marksRemoved.Add(title);
            layers.Remove(l);
        }
        for (var i = newEntries.Count - 1; i >= 0; i--) layers.Insert(0, newEntries[i]);
        return new MapUpdatePlan(root, kept, added, removed, marksRemoved);
    }
}

/// <summary>Reads a map for an update and writes it back with the time it was read.</summary>
public sealed class MapUpdateApi
{
    private readonly PortalClient _c;
    public MapUpdateApi(PortalClient c) => _c = c;

    public sealed record StoredMap(string Id, string Title, JsonElement Data, string UpdatedAt);

    public async Task<StoredMap> ReadAsync(string mapId, CancellationToken ct = default)
    {
        var e = await _c.JsonAsync(HttpMethod.Get, $"/items/{Uri.EscapeDataString(mapId)}", null, null, ct).ConfigureAwait(false);
        string? S(string n) => e.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        if (S("type") != "map") throw new PortalException("That item is not a map.");
        // Without the time it was read there is nothing to guard the write with, so there is no update.
        var at = S("updatedAt") ?? throw new PortalException("The portal did not say when the map last changed, so it cannot be updated safely.");
        if (!e.TryGetProperty("data", out var data)) throw new PortalException("The portal did not send the map's contents, so it cannot be updated.");
        return new StoredMap(mapId, S("title") ?? mapId, data.Clone(), at);
    }

    /// <summary>Writes the merged map. The portal refuses (409) when the map changed after it was read, and then nothing is written.</summary>
    public async Task WriteAsync(string mapId, JsonObject data, string readAt, CancellationToken ct = default)
    {
        try
        {
            await _c.JsonAsync(new HttpMethod("PATCH"), $"/items/{Uri.EscapeDataString(mapId)}",
                new Dictionary<string, object?> { ["data"] = data, ["expectedUpdatedAt"] = readAt }, null, ct).ConfigureAwait(false);
        }
        catch (PortalException ex) when (ex.StatusCode == 409)
        {
            throw new PortalException("The map was changed on the portal after it was read, so nothing was written. Open the update again to start from the latest version.", 409, ex);
        }
    }
}
