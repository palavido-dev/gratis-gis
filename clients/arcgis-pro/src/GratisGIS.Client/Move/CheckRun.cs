// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>One row read from the source: its id, its values by field name, and its shape as WKB (null for no shape).</summary>
public sealed record SourceRow(string Id, IReadOnlyDictionary<string, object?> Values, byte[]? Wkb);

/// <summary>
/// What the check needs from the source layer. The Pro add-in implements it over the geodatabase; the tests use a fake. It only reads:
/// nothing here can change or delete anything in the source.
/// </summary>
public interface ISourceLayer
{
    /// <summary>Every row, read now. Called twice per check, before and after the portal is read.</summary>
    Task<IReadOnlyList<SourceRow>> ReadRowsAsync(CancellationToken ct);
    /// <summary>The layer's latest edit date where it tracks edits, else null. Not every layer offers one.</summary>
    Task<DateTimeOffset?> LatestEditAsync(CancellationToken ct);
    /// <summary>True when the layer holds true curves, which cannot be checked until Pro's export is known to keep them.</summary>
    bool HasTrueCurves { get; }
}

/// <summary>Settles the rows whose shape hashes differ: vertex by vertex. Null in a run means every such row stays waiting.</summary>
public interface IShapeChecker
{
    Task<IReadOnlyDictionary<string, ShapeResult>> CheckAsync(IReadOnlyList<string> ids, CancellationToken ct);
}

/// <summary>
/// One check of a copied layer. The source is read before and after the portal is read, and the two reads are compared (a digest of the source's own
/// row hashes, plus the latest edit date where the layer has one), so an edit made on either side while the check ran is seen, never assumed away.
/// Read only on both sides.
/// </summary>
public sealed class CheckRun
{
    private readonly RowHashClient _portal;
    public CheckRun(RowHashClient portal) { _portal = portal; }

    /// <param name="kinds">The kind each field is hashed as, by field name: the source's own field types, asked of the portal as hints.</param>
    /// <param name="grid">The export's grid, needed when the layer has shapes.</param>
    public async Task<ComparisonReport> RunAsync(
        ISourceLayer source, string itemId, string layerId, IReadOnlyDictionary<string, HashKind> kinds, Grid? grid,
        IShapeChecker? shapes, CancellationToken ct = default)
    {
        var editBefore = await source.LatestEditAsync(ct).ConfigureAwait(false);
        var first = await HashSourceAsync(source, kinds, grid, ct).ConfigureAwait(false);
        var portal = await _portal.AllRowsAsync(itemId, layerId, kinds, grid, ct: ct).ConfigureAwait(false);
        var second = await HashSourceAsync(source, kinds, grid, ct).ConfigureAwait(false);
        var editAfter = await source.LatestEditAsync(ct).ConfigureAwait(false);

        // A source with shapes against a portal layer without (or the other way) shows up as shape hashes that do not match, never as a match.
        var forCompare = first;
        var markers = new SourceMarkers(SourceMarkers.FromRows(forCompare.Rows), SourceMarkers.FromRows(second.Rows), editBefore, editAfter);
        var report = RowComparison.Compare(forCompare.Rows, portal.Rows, source.HasTrueCurves, portal.Versions, markers, forCompare.Notes.Lines());
        if (shapes is not null && report.ShapeToCheck.Count > 0)
        {
            var results = await shapes.CheckAsync(report.ShapeToCheck, ct).ConfigureAwait(false);
            report = ShapeCheck.Apply(report, results);
        }
        return report;
    }

    private sealed record Hashed(IReadOnlyList<RowHashPair> Rows, AdaptNotes Notes, bool HasGeometry);

    private static async Task<Hashed> HashSourceAsync(ISourceLayer source, IReadOnlyDictionary<string, HashKind> kinds, Grid? grid, CancellationToken ct)
    {
        var rows = await source.ReadRowsAsync(ct).ConfigureAwait(false);
        var adapter = new SourceValueAdapter(null);
        var fields = kinds.OrderBy(k => k.Key, StringComparer.Ordinal).Select(k => new HashedField(k.Key, k.Value)).ToList();
        // The layer has shapes when any row has one.
        var withShapes = rows.Any(r => r.Wkb is not null);
        var list = new List<RowHashPair>(rows.Count);
        foreach (var r in rows)
        {
            var a = adapter.HashRow(fields, r.Values, r.Id);
            var g = RowHash.HashGeometry(r.Wkb, grid, withShapes).Geom;
            list.Add(new RowHashPair(r.Id, a.Why.Count > 0 || a.Attr.UnfitFields.Count > 0 ? RowHashes.Unfit : a.Attr.Attr, g));
        }
        return new Hashed(list, adapter.Notes, withShapes);
    }
}
