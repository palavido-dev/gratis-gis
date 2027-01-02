// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Globalization;
using System.Text.Json;

namespace GratisGIS.Client.Move;

/// <summary>A field as the portal's hash list reports it, in hash order.</summary>
/// <param name="Kind">The kind the portal hashes the field as, or null when its type cannot be hashed (yes/no, multi select).</param>
public sealed record PortalHashField(string Name, string Label, string PortalType, string? Kind, int? Tag);

public sealed record PortalRowHashes(
    IReadOnlyList<PortalHashField> Fields,
    IReadOnlyList<RowHashPair> Rows,
    PortalVersions Versions,
    string? AsOf,
    bool HasGeometry,
    int Pages);

/// <summary>The compare refuses to start or to go on, with a line a person can read.</summary>
public sealed class RowHashRefused : Exception
{
    public RowHashRefused(string message) : base(message) { }
}

/// <summary>
/// Reads the portal's row hashes (GET items/:id/layers/:layerId/row-hashes): the field list first, then every page by its cursor.
/// It stops, with a line naming why, rather than hand back a list that cannot be trusted: a different hash version, a layer that changed
/// between pages, a field the portal hashes as something else than was asked, a field that cannot be hashed at all, or a cursor that does not move.
/// </summary>
public sealed class RowHashClient
{
    private readonly PortalClient _portal;
    public const int MaxPages = 200_000;

    public RowHashClient(PortalClient portal) { _portal = portal; }

    public static string KindWord(HashKind k) => k.ToString().ToLowerInvariant();

    private static string Path(string itemId, string layerId) => $"items/{itemId}/layers/{layerId}/row-hashes";

    private static string R(double d) => d.ToString("R", CultureInfo.InvariantCulture);

    private static List<KeyValuePair<string, string>> Query(IReadOnlyDictionary<string, HashKind>? kinds, Grid? grid, int limit, string? after, string? asOf)
    {
        var q = new List<KeyValuePair<string, string>> { new("limit", limit.ToString(CultureInfo.InvariantCulture)) };
        if (kinds is { Count: > 0 })
            q.Add(new("kinds", string.Join(",", kinds.OrderBy(k => k.Key, StringComparer.Ordinal).Select(k => $"{k.Key}:{KindWord(k.Value)}"))));
        if (grid is not null)
        {
            q.Add(new("xmin", R(grid.Xmin)));
            q.Add(new("ymin", R(grid.Ymin)));
            q.Add(new("resolution", R(grid.Resolution)));
        }
        if (after is not null) q.Add(new("after", after));
        if (asOf is not null) q.Add(new("asOf", asOf));
        return q;
    }

    private static void CheckSpec(JsonElement page)
    {
        var spec = page.TryGetProperty("hashSpec", out var s) && s.ValueKind == JsonValueKind.Number ? s.GetInt32() : -1;
        if (spec != RowHash.Spec)
            throw new RowHashRefused($"GratisGIS answered with row hash version {(spec < 0 ? "none" : spec.ToString(CultureInfo.InvariantCulture))}, and this add-in checks version {RowHash.Spec}. Update the add-in or the portal, then check again.");
    }

    private static List<PortalHashField> ReadFields(JsonElement page)
    {
        var list = new List<PortalHashField>();
        foreach (var f in page.GetProperty("fields").EnumerateArray())
        {
            var kind = f.TryGetProperty("kind", out var k) && k.ValueKind == JsonValueKind.String ? k.GetString() : null;
            int? tag = f.TryGetProperty("tag", out var t) && t.ValueKind == JsonValueKind.Number ? t.GetInt32() : null;
            list.Add(new PortalHashField(f.GetProperty("name").GetString()!, f.TryGetProperty("label", out var l) && l.ValueKind == JsonValueKind.String ? l.GetString()! : f.GetProperty("name").GetString()!,
                f.GetProperty("portalType").GetString()!, kind, tag));
        }
        return list;
    }

    /// <summary>The fields in hash order with the kind each is hashed as, and whether the layer has shapes. Nothing is hashed.</summary>
    public async Task<(IReadOnlyList<PortalHashField> Fields, bool HasGeometry, long SyncVersion)> FieldsAsync(
        string itemId, string layerId, IReadOnlyDictionary<string, HashKind>? kinds, CancellationToken ct = default)
    {
        var page = await _portal.JsonAsync(HttpMethod.Get, Path(itemId, layerId), query: Query(kinds, null, 0, null, null), ct: ct).ConfigureAwait(false);
        CheckSpec(page);
        var fields = ReadFields(page);
        CheckKinds(fields, kinds);
        return (fields, page.GetProperty("hasGeometry").GetBoolean(), page.GetProperty("syncVersion").GetInt64());
    }

    private static void CheckKinds(IReadOnlyList<PortalHashField> fields, IReadOnlyDictionary<string, HashKind>? asked)
    {
        var unhashable = fields.Where(f => f.Kind is null).Select(f => f.Name).ToList();
        if (unhashable.Count > 0)
            throw new RowHashRefused($"The layer has field(s) GratisGIS cannot hash: {string.Join(", ", unhashable)}. They would be skipped in the check, so the check does not run.");
        if (asked is null) return;
        foreach (var (name, kind) in asked)
        {
            var f = fields.FirstOrDefault(x => string.Equals(x.Name, name, StringComparison.Ordinal));
            if (f is null) throw new RowHashRefused($"The field {name} is not in the portal's list for this layer.");
            if (!string.Equals(f.Kind, KindWord(kind), StringComparison.Ordinal))
                throw new RowHashRefused($"The field {name} is hashed by GratisGIS as {f.Kind}, and the source side hashes it as {KindWord(kind)}. They cannot be compared.");
        }
    }

    /// <summary>Every row's hashes. <paramref name="grid"/> is the export's grid and is needed when the layer has shapes.</summary>
    public async Task<PortalRowHashes> AllRowsAsync(
        string itemId, string layerId, IReadOnlyDictionary<string, HashKind>? kinds, Grid? grid, int pageSize = 2000, int? maxRows = null, CancellationToken ct = default)
    {
        var (fields, hasGeometry, listVersion) = await FieldsAsync(itemId, layerId, kinds, ct).ConfigureAwait(false);
        if (hasGeometry && grid is null) throw new RowHashRefused("This layer has shapes, so the grid of the export is needed to hash them.");
        var rows = new List<RowHashPair>();
        // The version the field list gave counts as the first: a layer that changed between that call and the first page is caught too.
        long? first = listVersion;
        long? differs = null;
        long? last = listVersion;
        string? asOf = null;
        string? after = null;
        var pages = 0;
        var seenCursors = new HashSet<string>(StringComparer.Ordinal);
        while (true)
        {
            if (++pages > MaxPages) throw new RowHashRefused("The list of row hashes has too many pages. It was stopped.");
            var page = await _portal.JsonAsync(HttpMethod.Get, Path(itemId, layerId), query: Query(kinds, grid, pageSize, after, asOf), ct: ct).ConfigureAwait(false);
            CheckSpec(page);
            var version = page.GetProperty("syncVersion").GetInt64();
            var pageAsOf = page.GetProperty("asOf").GetString();
            if (asOf is null) asOf = pageAsOf;
            else if (!string.Equals(pageAsOf, asOf, StringComparison.Ordinal))
                throw new RowHashRefused("GratisGIS answered a later page for a different moment than the first. The check was stopped; run it again.");
            if (version != first) differs ??= version;
            last = version;
            var pageFields = ReadFields(page);
            CheckKinds(pageFields, kinds);
            if (!pageFields.SequenceEqual(fields))
                throw new RowHashRefused("The fields of the layer changed while the hashes were being read. The check was stopped; run it again.");
            foreach (var r in page.GetProperty("rows").EnumerateArray())
                rows.Add(new RowHashPair(r.GetProperty("id").GetString()!, r.GetProperty("attr").GetString()!, r.GetProperty("geom").GetString()!));
            if (maxRows is { } cap && rows.Count > cap) throw new RowHashRefused(CheckRun.TooMany("GratisGIS"));
            // The end is a cursor that is null. A cursor that is missing, or is not text, is an answer that is not understood, never the end.
            if (!page.TryGetProperty("nextCursor", out var nc) || (nc.ValueKind != JsonValueKind.String && nc.ValueKind != JsonValueKind.Null))
                throw new RowHashRefused("GratisGIS gave no page cursor and did not say the list had ended. The check was stopped.");
            var next = nc.ValueKind == JsonValueKind.String ? nc.GetString() : null;
            if (next is null) break;
            // A cursor seen before would loop forever: the portal's list is not moving.
            if (!seenCursors.Add(next)) throw new RowHashRefused("GratisGIS gave the same page cursor twice. The check was stopped.");
            after = next;
        }
        // A version that differed on any page counts as the last one: the layer changed meanwhile.
        var lastVersion = differs ?? last;
        return new PortalRowHashes(fields, rows, new PortalVersions(first, lastVersion), asOf, hasGeometry, pages);
    }
}
