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
    /// <summary>Every row, read now, one at a time. Called twice per check, before and after the portal is read.</summary>
    IAsyncEnumerable<SourceRow> ReadRowsAsync(CancellationToken ct);
    /// <summary>The layer's latest edit date where it tracks edits, else null. Not every layer offers one.</summary>
    Task<DateTimeOffset?> LatestEditAsync(CancellationToken ct);
    /// <summary>True when the layer holds true curves, which cannot be checked until Pro's export is known to keep them.</summary>
    bool HasTrueCurves { get; }
    /// <summary>From the layer's geometry type, never from its rows: a layer of points where no row has a shape yet is still a layer with shapes.</summary>
    bool HasShapes { get; }
    /// <summary>The source fields the check leaves out on purpose, by name, for the report.</summary>
    IReadOnlyList<string> LeftOutFields { get; }
}

/// <summary>Settles the rows whose shape hashes differ: vertex by vertex. Null in a run means every such row stays waiting.</summary>
public interface IShapeChecker
{
    Task<IReadOnlyDictionary<string, ShapeResult>> CheckAsync(IReadOnlyList<string> ids, CancellationToken ct);
}

/// <summary>The result of one check: a report, or a plain line that it did not finish. Never both, never neither: an error, a cancel or an expired sign-in can not read as a match.</summary>
public sealed record CheckOutcome(ComparisonReport? Report, string? DidNotFinish)
{
    /// <summary>The copy this check was run for. The move report requires them to be the copy's own run and job.</summary>
    public string? RunId { get; init; }
    public string? CopyJobId { get; init; }

    public IReadOnlyList<string> Lines() => Report is not null
        ? Report.Lines()
        : new[] { "The check did not finish: " + DidNotFinish, "Nothing was compared, so nothing can be said about whether the layers match." };
}

/// <summary>Which copy a check is for.</summary>
public sealed record CopyIdentity(string RunId, string CopyJobId);

/// <summary>
/// One check of a copied layer. The source is read before and after the portal is read, and the two reads are compared (a digest of the source's own
/// row hashes, plus the latest edit date where the layer has one), so an edit made on either side while the check ran is seen, never assumed away.
/// Read only on both sides.
/// </summary>
public sealed class CheckRun
{
    /// <summary>The most rows a check holds in memory for now. Above this the check is refused with a plain line until the real limit has been measured on the PC.</summary>
    public const int MaxRows = 200_000;

    private readonly RowHashClient _portal;
    public CheckRun(RowHashClient portal) { _portal = portal; }

    /// <param name="kinds">The kind each field is hashed as, by field name: the source's own field types, asked of the portal as hints.</param>
    /// <param name="grid">The export's grid, needed when the layer has shapes.</param>
    /// <param name="copy">The run and copy job this check is for, copied into the outcome. Without it the move report cannot tie the check to a copy.</param>
    /// <param name="offsets">The time zone and the choices for dates in a gap or an overlap, from the Check screen. Needed for any layer with a date field.</param>
    public async Task<CheckOutcome> RunAsync(
        ISourceLayer source, string itemId, string layerId, IReadOnlyDictionary<string, HashKind> kinds, Grid? grid,
        OffsetWriter? offsets, IShapeChecker? shapes, CopyIdentity? copy = null, CancellationToken ct = default)
    {
        CheckOutcome Done(ComparisonReport? r, string? why) => new(r, why) { RunId = copy?.RunId, CopyJobId = copy?.CopyJobId };
        try
        {
            return Done(await RunCoreAsync(source, itemId, layerId, kinds, grid, offsets, shapes, ct).ConfigureAwait(false), null);
        }
        catch (OperationCanceledException)
        {
            return Done(null, "it was canceled.");
        }
        catch (RowHashRefused e)
        {
            return Done(null, e.Message);
        }
        catch (Exception e)
        {
            return Done(null, e.Message.Length > 0 ? e.Message : "something went wrong.");
        }
    }

    private async Task<ComparisonReport> RunCoreAsync(
        ISourceLayer source, string itemId, string layerId, IReadOnlyDictionary<string, HashKind> kinds, Grid? grid,
        OffsetWriter? offsets, IShapeChecker? shapes, CancellationToken ct)
    {
        // The field lists first: a mismatch is named here, not shown later as every row differing.
        var (fields, hasGeometry, _) = await _portal.FieldsAsync(itemId, layerId, kinds, ct).ConfigureAwait(false);
        var portalNames = fields.Where(f => f.Kind is not null).Select(f => f.Name).ToHashSet(StringComparer.Ordinal);
        var missing = kinds.Keys.Where(k => !portalNames.Contains(k)).OrderBy(k => k, StringComparer.Ordinal).ToList();
        var extra = portalNames.Where(n => !kinds.ContainsKey(n)).OrderBy(n => n, StringComparer.Ordinal).ToList();
        if (missing.Count > 0) throw new RowHashRefused("These fields are in the source and not in GratisGIS: " + string.Join(", ", missing) + ".");
        if (extra.Count > 0) throw new RowHashRefused("These fields are in GratisGIS and not in the source (or were left out of the check on one side): " + string.Join(", ", extra) + ".");
        if (source.HasShapes != hasGeometry)
            throw new RowHashRefused(source.HasShapes
                ? "The source layer has shapes and the layer in GratisGIS has none."
                : "The layer in GratisGIS has shapes and the source layer has none.");
        if (hasGeometry && grid is null) throw new RowHashRefused("This layer has shapes, so the grid of the export is needed.");

        var editBefore = await source.LatestEditAsync(ct).ConfigureAwait(false);
        var adapter = new SourceValueAdapter(offsets);
        var hashed = kinds.OrderBy(k => k.Key, StringComparer.Ordinal).Select(k => new HashedField(k.Key, k.Value)).ToList();

        var firstDigest = new MarkerDigest();
        var sourceRows = new List<RowHashPair>();
        await foreach (var r in source.ReadRowsAsync(ct).ConfigureAwait(false))
        {
            if (sourceRows.Count >= MaxRows) throw new RowHashRefused(TooMany("source"));
            var pair = HashOne(adapter, hashed, grid, hasGeometry, r);
            sourceRows.Add(pair);
            firstDigest.Add(pair);
        }

        var portal = await _portal.AllRowsAsync(itemId, layerId, kinds, grid, maxRows: MaxRows, ct: ct).ConfigureAwait(false);

        // The second read keeps nothing but its digest.
        var secondDigest = new MarkerDigest();
        var second = new SourceValueAdapter(offsets);
        await foreach (var r in source.ReadRowsAsync(ct).ConfigureAwait(false))
            secondDigest.Add(HashOne(second, hashed, grid, hasGeometry, r));
        var editAfter = await source.LatestEditAsync(ct).ConfigureAwait(false);

        var markers = new SourceMarkers(firstDigest.Result(), secondDigest.Result(), editBefore, editAfter);
        var report = RowComparison.Compare(sourceRows, portal.Rows, source.HasTrueCurves, portal.Versions, markers, adapter.Notes.Lines())
            with
            {
                LeftOutFields = source.LeftOutFields,
                SourceDigest = firstDigest.Result(),
                CheckedFieldCount = kinds.Count,
                HasShapes = hasGeometry,
                HasDateFields = kinds.Values.Any(k => k is HashKind.DateTime or HashKind.DateOnly or HashKind.TimeOnly or HashKind.OffsetDateTime),
            };
        if (shapes is not null && report.ShapeToCheck.Count > 0)
        {
            var results = await shapes.CheckAsync(report.ShapeToCheck, ct).ConfigureAwait(false);
            report = ShapeCheck.Apply(report, results);
        }
        return report;
    }

    /// <summary>
    /// The digest of the source's row hashes, taken the same way as the check takes its own. Read before a copy, it is the source's fingerprint: if the check's digest
    /// is the same afterwards, the source did not change in between. Reads the source once and keeps only the digest.
    /// </summary>
    public static async Task<string> SourceDigestAsync(ISourceLayer source, IReadOnlyDictionary<string, HashKind> kinds, Grid? grid, OffsetWriter? offsets, CancellationToken ct = default)
    {
        var hashed = kinds.OrderBy(k => k.Key, StringComparer.Ordinal).Select(k => new HashedField(k.Key, k.Value)).ToList();
        var adapter = new SourceValueAdapter(offsets);
        var digest = new MarkerDigest();
        var count = 0;
        await foreach (var r in source.ReadRowsAsync(ct).ConfigureAwait(false))
        {
            if (++count > MaxRows) throw new RowHashRefused(TooMany("source"));
            digest.Add(HashOne(adapter, hashed, grid, source.HasShapes, r));
        }
        return digest.Result();
    }

    internal static string TooMany(string side) =>
        $"The {side} layer has more than {MaxRows:N0} rows. Checking a layer that big is not available yet, because how much memory it needs has not been measured. Nothing was compared.";

    private static RowHashPair HashOne(SourceValueAdapter adapter, IReadOnlyList<HashedField> fields, Grid? grid, bool hasGeometry, SourceRow r)
    {
        var a = adapter.HashRow(fields, r.Values, r.Id);
        var g = RowHash.HashGeometry(r.Wkb, grid, hasGeometry).Geom;
        return new RowHashPair(r.Id, a.Why.Count > 0 || a.Attr.UnfitFields.Count > 0 ? RowHashes.Unfit : a.Attr.Attr, g);
    }
}
