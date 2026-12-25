// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>
/// One side of the definition query proof (SDE, or GratisGIS). It answers two questions about the rows of the layer, and it only reads: it never
/// changes a layer, a map or a query. The source side uses the layer's own definition query; the portal side uses the rewritten where clause the plan
/// would set. The ids are the move's own row ids (the GlobalIDs the copy paired by).
/// </summary>
public interface IQueryRowSide
{
    /// <summary>
    /// The ids of every row the given where clause shows on this side (an empty clause shows every row). Reads every page to the end and throws if it
    /// cannot: a cut answer is never returned as if it were whole. It must not be served from any cache, because the second read has to see the data again.
    /// </summary>
    Task<IReadOnlyCollection<string>> IdsShownAsync(string where, CancellationToken ct);

    /// <summary>How many rows the where clause shows, counted by the side itself (not by counting the ids), so a cut or paged answer is caught.</summary>
    Task<long> CountShownAsync(string where, CancellationToken ct);

    /// <summary>
    /// The ids of every row this side holds without any query, read to the end like <see cref="IdsShownAsync"/>. The proof checks the count against
    /// <see cref="CountAllAsync"/>, checks that the shown ids are among them, and compares the two sides' lists, so a total nobody verified (one that
    /// counts rows the reader cannot see) cannot make a wrong rewrite look like "some rows".
    /// </summary>
    Task<IReadOnlyCollection<string>> IdsAllAsync(CancellationToken ct);

    /// <summary>How many rows this side holds without any query.</summary>
    Task<long> CountAllAsync(CancellationToken ct);
}

/// <summary>
/// Builds the <see cref="QueryProof"/> that lets a switch carry a definition query over. Both sides are read twice, and the proof is only given as
/// equal when the second read of each side agrees with the first: rows that change while the sides are compared are not a proof. A side that gives a
/// blank id, the same id twice or an id that is not an id is never proven (the digest is left empty and the proof is not equal), and so is a read that
/// throws or is cancelled: the error goes to the caller, never to a "matches". Each side is read with the where clause the proof records (the layer's own
/// query for the source, the rewritten one for the portal), and the number of ids must equal the count the side itself gives for that clause. Even then,
/// whether the rows are enough to prove the rewrite is a separate question (<see cref="QueryProof.Informative"/>). The proof holds only up to its second
/// read. Re-reading the portal side after the switch sets the query, with the clause it set, is NOT built yet: it is on the Pro list for the move step.
/// </summary>
public static class QueryProofBuilder
{
    public static async Task<QueryProof> BuildAsync(string sourceWhere, string rewrittenWhere, IQueryRowSide source, IQueryRowSide portal, CancellationToken ct)
    {
        var s1 = await Read(source, sourceWhere, ct).ConfigureAwait(false);
        var p1 = await Read(portal, rewrittenWhere, ct).ConfigureAwait(false);
        // The same again: whatever moved between the two reads is not a match.
        var s2 = await Read(source, sourceWhere, ct).ConfigureAwait(false);
        var p2 = await Read(portal, rewrittenWhere, ct).ConfigureAwait(false);
        var steady = s1 == s2 && p1 == p2;
        // A digest of nothing is not a proof either: "no rows" on both sides still has to come from a good read, but a bad read must never look like it.
        var ok = steady && s1.Good && p1.Good;
        return new QueryProof(rewrittenWhere, s1.Count, s1.All, ok ? s1.Digest : "", p1.Count, p1.All, ok ? p1.Digest : "", sourceWhere.Trim(), ok ? s1.AllDigest : "", ok ? p1.AllDigest : "");
    }

    private readonly record struct Side(long Count, long All, string Digest, string AllDigest, bool Good);

    private static async Task<Side> Read(IQueryRowSide side, string where, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var ids = await side.IdsShownAsync(where, ct).ConfigureAwait(false);
        var shown = await side.CountShownAsync(where, ct).ConfigureAwait(false);
        var all = await side.CountAllAsync(ct).ConfigureAwait(false);
        var everyId = await side.IdsAllAsync(ct).ConfigureAwait(false);
        var good = all >= 0 && ids.Count <= all && shown == ids.Count && everyId.Count == all;
        var shownIds = Normalize(ids, ref good);
        var allIds = Normalize(everyId, ref good);
        // Every shown row must be one of the rows the side holds: otherwise the two reads do not describe the same layer.
        if (!shownIds.IsSubsetOf(allIds)) good = false;
        return new Side(ids.Count, all, QueryProof.Digest(shownIds), QueryProof.Digest(allIds), good);
    }

    private static HashSet<string> Normalize(IReadOnlyCollection<string> raw, ref bool good)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var r in raw)
        {
            var id = RowComparison.NormalizeId(r ?? "");
            if (!Guid.TryParse(id, out _) || !seen.Add(id)) good = false;
        }
        return seen;
    }
}
