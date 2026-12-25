// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>One row's hashes, from either side. The id is the feature id (lower case, no braces).</summary>
public sealed record RowHashPair(string Id, string Attr, string Geom);

public sealed record ComparisonReport(
    int SourceRows,
    int PortalRows,
    int Matched,
    IReadOnlyList<string> Differing,
    IReadOnlyList<string> MissingOnPortal,
    IReadOnlyList<string> ExtraOnPortal,
    IReadOnlyList<string> CannotCompare,
    IReadOnlyList<string> ShapeToCheck,
    IReadOnlyList<string> IgnoredByDesign)
{
    /// <summary>True only when every row on both sides matched through the match check. Nothing "cannot compare" and nothing waiting for a shape check counts.</summary>
    public bool AllMatch => Matched == SourceRows && SourceRows == PortalRows && Differing.Count == 0 && MissingOnPortal.Count == 0
        && ExtraOnPortal.Count == 0 && CannotCompare.Count == 0 && ShapeToCheck.Count == 0;

    public IReadOnlyList<string> Lines()
    {
        var l = new List<string> { $"{Matched} of {SourceRows} rows match." };
        if (Differing.Count > 0) l.Add($"{Differing.Count} row(s) differ.");
        if (MissingOnPortal.Count > 0) l.Add($"{MissingOnPortal.Count} row(s) are missing in GratisGIS.");
        if (ExtraOnPortal.Count > 0) l.Add($"{ExtraOnPortal.Count} row(s) are in GratisGIS and not in the source.");
        if (CannotCompare.Count > 0) l.Add($"{CannotCompare.Count} row(s) cannot be compared (a value does not fit, or a shape cannot be hashed). They are not counted as matching.");
        if (ShapeToCheck.Count > 0) l.Add($"{ShapeToCheck.Count} row(s) match on their values and need their shapes checked vertex by vertex.");
        l.AddRange(IgnoredByDesign);
        return l;
    }
}

/// <summary>
/// Compares the two lists of row hashes. A row is counted as matching only through <see cref="RowHashes.Matches"/>, so a
/// row with a value that does not fit or a shape that was refused, even on both sides, is "cannot compare" and never
/// "matches". Order is never relied on: the rows are paired by id.
/// </summary>
public static class RowComparison
{
    public static string NormalizeId(string id) => id.Trim().Trim('{', '}').ToLowerInvariant();

    /// <param name="layerHasTrueCurves">A layer with true curves cannot be checked by shape until it is known that Pro's export keeps them, so every row's shape is "cannot compare".</param>
    /// <param name="ignoredByDesign">Lines for what the check does not see on purpose (<see cref="AdaptNotes.Lines"/>).</param>
    public static ComparisonReport Compare(
        IEnumerable<RowHashPair> source,
        IEnumerable<RowHashPair> portal,
        bool layerHasTrueCurves = false,
        IEnumerable<string>? ignoredByDesign = null)
    {
        var src = Index(source, "source");
        var por = Index(portal, "GratisGIS");
        var matched = 0;
        var differing = new List<string>();
        var cannot = new List<string>();
        var shape = new List<string>();
        foreach (var (id, s) in src.OrderBy(k => k.Key, StringComparer.Ordinal))
        {
            if (!por.TryGetValue(id, out var p)) continue;
            // The values first. A row that cannot be compared is reported as that, whatever the other side says.
            if (!RowHashes.Comparable(s.Attr) || !RowHashes.Comparable(p.Attr)) { cannot.Add(id); continue; }
            if (!RowHashes.Matches(s.Attr, p.Attr)) { differing.Add(id); continue; }
            if (layerHasTrueCurves) { cannot.Add(id); continue; }
            if (!RowHashes.Comparable(s.Geom) || !RowHashes.Comparable(p.Geom)) { shape.Add(id); continue; }
            if (RowHashes.Matches(s.Geom, p.Geom)) matched++;
            else shape.Add(id);
        }
        var missing = src.Keys.Where(k => !por.ContainsKey(k)).OrderBy(k => k, StringComparer.Ordinal).ToList();
        var extra = por.Keys.Where(k => !src.ContainsKey(k)).OrderBy(k => k, StringComparer.Ordinal).ToList();
        return new ComparisonReport(src.Count, por.Count, matched, differing, missing, extra, cannot, shape, (ignoredByDesign ?? Array.Empty<string>()).ToList());
    }

    private static Dictionary<string, RowHashPair> Index(IEnumerable<RowHashPair> rows, string side)
    {
        var d = new Dictionary<string, RowHashPair>(StringComparer.Ordinal);
        foreach (var r in rows)
        {
            var id = NormalizeId(r.Id);
            // Two rows with one id cannot be told apart: the check stops rather than choose one.
            if (!d.TryAdd(id, r with { Id = id })) throw new InvalidOperationException($"The {side} list has the id {id} twice, so the rows cannot be compared.");
        }
        return d;
    }
}
