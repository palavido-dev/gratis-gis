// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>
/// One side of the definition query proof (SDE, or GratisGIS). It answers two questions about the rows of the layer, and it only reads: it never
/// changes a layer, a map or a query. The source side uses the layer's own definition query; the portal side uses the rewritten where clause the plan
/// would set. The ids are the move's own row ids (the GlobalIDs the copy paired by).
/// </summary>
public interface IQueryRowSide
{
    /// <summary>The ids of every row the definition query shows on this side.</summary>
    Task<IReadOnlyCollection<string>> IdsShownAsync(CancellationToken ct);

    /// <summary>How many rows this side holds without any query.</summary>
    Task<long> CountAllAsync(CancellationToken ct);
}

/// <summary>
/// Builds the <see cref="QueryProof"/> that lets a switch carry a definition query over. Both sides are read twice, and the proof is only given as
/// equal when the second read of each side agrees with the first: rows that change while the sides are compared are not a proof. A side that gives a
/// blank id, the same id twice or an id that is not an id is never proven (the digest is left empty and the proof is not equal), and so is a read that
/// throws or is cancelled: the error goes to the caller, never to a "matches".
/// </summary>
public static class QueryProofBuilder
{
    public static async Task<QueryProof> BuildAsync(string rewrittenWhere, IQueryRowSide source, IQueryRowSide portal, CancellationToken ct)
    {
        var s1 = await Read(source, ct).ConfigureAwait(false);
        var p1 = await Read(portal, ct).ConfigureAwait(false);
        // The same again: whatever moved between the two reads is not a match.
        var s2 = await Read(source, ct).ConfigureAwait(false);
        var p2 = await Read(portal, ct).ConfigureAwait(false);
        var steady = s1 == s2 && p1 == p2;
        // A digest of nothing is not a proof either: "no rows" on both sides still has to come from a good read, but a bad read must never look like it.
        var ok = steady && s1.Good && p1.Good;
        return new QueryProof(rewrittenWhere, s1.Count, s1.All, ok ? s1.Digest : "", p1.Count, p1.All, ok ? p1.Digest : "");
    }

    private readonly record struct Side(long Count, long All, string Digest, bool Good);

    private static async Task<Side> Read(IQueryRowSide side, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var ids = await side.IdsShownAsync(ct).ConfigureAwait(false);
        var all = await side.CountAllAsync(ct).ConfigureAwait(false);
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var good = all >= 0 && ids.Count <= all;
        var normalized = new List<string>(ids.Count);
        foreach (var raw in ids)
        {
            var id = RowComparison.NormalizeId(raw ?? "");
            if (!Guid.TryParse(id, out _) || !seen.Add(id)) { good = false; continue; }
            normalized.Add(id);
        }
        return new Side(ids.Count, all, QueryProof.Digest(normalized), good);
    }
}
