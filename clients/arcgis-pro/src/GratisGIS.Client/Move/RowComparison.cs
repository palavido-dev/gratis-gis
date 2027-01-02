// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>One row's hashes, from either side. The id is the feature id (lower case, no braces).</summary>
public sealed record RowHashPair(string Id, string Attr, string Geom);

/// <summary>
/// The layer's version on the portal as the first and last page of the hash list gave it (the page carries syncVersion). If the two differ,
/// the layer changed during the compare and nothing it says can be trusted.
/// </summary>
public readonly record struct PortalVersions(long? FirstPage, long? LastPage)
{
    /// <summary>A version that was not given on either page is unknown, never "unchanged".</summary>
    public bool Unknown => FirstPage is null || LastPage is null;
    public bool Changed => !Unknown && FirstPage != LastPage;
}

/// <summary>
/// A marker of the source side before and after the compare (for example its row hashes digested, see <see cref="FromRows"/>). Null on either side
/// means the source could not give one, which the report says: it is never taken to mean "nothing changed".
/// </summary>
/// <param name="LatestEditBefore">Where the source tracks edits, its latest edit date before the check, else null. Which layers offer it is for the PC build to find out.</param>
/// <param name="LatestEditAfter">The same, after the check. One given and the other not is unknown.</param>
public readonly record struct SourceMarkers(string? Before, string? After, DateTimeOffset? LatestEditBefore = null, DateTimeOffset? LatestEditAfter = null)
{
    private bool EditDateHalfGiven => (LatestEditBefore is null) != (LatestEditAfter is null);
    public bool Unknown => Before is null || After is null || EditDateHalfGiven;
    public bool Changed => (!(Before is null || After is null) && !string.Equals(Before, After, StringComparison.Ordinal))
        || (LatestEditBefore is not null && LatestEditAfter is not null && LatestEditBefore != LatestEditAfter);

    /// <summary>A marker made from the source's own row hashes, in id order: the row count and a SHA-256 over every id and hash. It works the same for a file geodatabase and an enterprise layer.</summary>
    public static string FromRows(IEnumerable<RowHashPair> rows)
    {
        var sorted = rows.Select(r => (Id: RowComparison.NormalizeId(r.Id), r.Attr, r.Geom)).OrderBy(r => r.Id, StringComparer.Ordinal).ToList();
        using var sha = System.Security.Cryptography.SHA256.Create();
        var text = string.Join("\n", sorted.Select(r => r.Id + "|" + r.Attr + "|" + r.Geom));
        return sorted.Count + ":" + Convert.ToHexString(sha.ComputeHash(System.Text.Encoding.UTF8.GetBytes(text))).ToLowerInvariant();
    }
}

/// <summary>
/// An order-independent digest of rows as they stream by: the row count and the sum, modulo 2 to the 256, of a SHA-256 of each row's id and two hashes.
/// It holds a few numbers, never the rows, so a second read of a big layer costs no memory.
/// </summary>
public sealed class MarkerDigest
{
    private System.Numerics.BigInteger _sum;
    private long _count;
    private static readonly System.Numerics.BigInteger Mod = System.Numerics.BigInteger.One << 256;

    public void Add(RowHashPair r)
    {
        var text = RowComparison.NormalizeId(r.Id) + "|" + r.Attr + "|" + r.Geom;
        var h = System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(text));
        _sum = (_sum + new System.Numerics.BigInteger(h, isUnsigned: true, isBigEndian: true)) % Mod;
        _count++;
    }

    public string Result() => _count + ":" + _sum.ToString("x");
}

public sealed record ComparisonReport(
    int SourceRows,
    int PortalRows,
    int Matched,
    IReadOnlyList<string> Differing,
    IReadOnlyList<string> MissingOnPortal,
    IReadOnlyList<string> ExtraOnPortal,
    IReadOnlyList<string> CannotCompare,
    IReadOnlyList<string> ShapeToCheck,
    IReadOnlyList<string> IgnoredByDesign,
    bool PortalChanged,
    bool SourceChanged,
    bool SourceChangeUnknown,
    bool PortalVersionUnknown)
{
    /// <summary>Rows whose values match and whose shapes match to within the tolerance but not exactly. Counted apart from <see cref="Matched"/>.</summary>
    public int MatchedWithinTolerance { get; init; }

    /// <summary>The largest distance, in metres, between paired vertices found while checking shapes. Null when no shape was measured.</summary>
    public double? LargestShapeDifferenceMeters { get; init; }

    /// <summary>Why a row is listed as differing, missing, extra, cannot compare or still waiting for its shape, by normalized row id, in plain words. A row with no entry here has no more to say than its list.</summary>
    public IReadOnlyDictionary<string, string> Reasons { get; init; } = new Dictionary<string, string>();

    /// <summary>The layer's version on the portal as every page of the compare saw it. Null when it was not given or changed meanwhile.</summary>
    public long? PortalVersion { get; init; }

    /// <summary>How many fields the check hashed. Null when the check did not say, which the move report treats as unknown.</summary>
    public int? CheckedFieldCount { get; init; }
    /// <summary>Whether the layer has shapes, as the check read it. Null when not said.</summary>
    public bool? HasShapes { get; init; }
    /// <summary>Whether a checked field holds a date or time, so a time zone choice has to be on record. Null when not said.</summary>
    public bool? HasDateFields { get; init; }

    /// <summary>The digest of the source's rows as the check first read them. The move report compares it with the one taken before the copy. Null when the check did not make one.</summary>
    public string? SourceDigest { get; init; }

    /// <summary>Fields the check leaves out on purpose, by name (for the "not part of this check" block).</summary>
    public IReadOnlyList<string> LeftOutFields { get; init; } = Array.Empty<string>();

    /// <summary>What a match here says nothing about. Always part of the report, so "all rows match" never stands alone.</summary>
    public IReadOnlyList<string> NotPartOfCheck()
    {
        var left = LeftOutFields.Count == 0 ? "none" : string.Join(", ", LeftOutFields);
        return new[]
        {
            "Not part of this check:",
            "  Photos and other attachments (the attachment result is the check for files).",
            "  Related records (rows in other tables).",
            "  Z and M values (a shape that has them is not compared).",
            "  True curves (not compared yet).",
            $"  Fields left out on purpose: {left}.",
            "  Yes/no and pick-many fields (they cannot be compared; the check stops when a layer has one).",
        };
    }

    /// <summary>Shown before the check starts.</summary>
    public const string AskNoEdits = "Please do not edit the source layer, or the layer in GratisGIS, while the check runs.";

    /// <summary>Always part of the report: the check compares the layer as it was at the start and at the end.</summary>
    public const string UndoneEditNote = "An edit that was made and undone while the check ran is not seen.";

    /// <summary>
    /// True only when there were rows, every row on both sides matched through the match check, and neither side is known or suspected to have changed
    /// meanwhile. Nothing "cannot compare", nothing waiting for a shape check and nothing "unknown" counts.
    /// </summary>
    public bool AllMatch => SourceRows > 0 && Matched + MatchedWithinTolerance == SourceRows && SourceRows == PortalRows && Differing.Count == 0 && MissingOnPortal.Count == 0
        && ExtraOnPortal.Count == 0 && CannotCompare.Count == 0 && ShapeToCheck.Count == 0
        && !PortalChanged && !SourceChanged && !SourceChangeUnknown && !PortalVersionUnknown;

    private const int RowsShown = 10;

    /// <summary>
    /// The rows that are not matches, one line each with the reason, the first ten in all (differing first, then missing, extra, cannot compare, waiting
    /// for a shape), then a count of the rest. The row is named by its id as the source gives it. Empty when every row matches.
    /// </summary>
    public IReadOnlyList<string> RowLines()
    {
        var all = new List<(string Id, string Default)>();
        all.AddRange(Differing.Select(i => (i, "its values or its shape differ")));
        all.AddRange(MissingOnPortal.Select(i => (i, "it is in the source and missing in GratisGIS")));
        all.AddRange(ExtraOnPortal.Select(i => (i, "it is in GratisGIS and not in the source")));
        all.AddRange(CannotCompare.Select(i => (i, "it cannot be compared")));
        all.AddRange(ShapeToCheck.Select(i => (i, "its values match and its shape was not checked vertex by vertex")));
        var lines = all.Take(RowsShown).Select(x => ReportText.Clean($"Row {ReportText.Clean(x.Id, ReportText.IdMax)}: {(Reasons.TryGetValue(x.Id, out var why) ? why : x.Default)}.")).ToList();
        if (all.Count > RowsShown) lines.Add($"And {all.Count - RowsShown} more rows.");
        return lines;
    }

    private static string FormatMeters(double? m) => m is null ? "not measured" : m.Value < 0.001 ? "under 1 mm" : $"{m.Value * 100:0.0} cm";

    public IReadOnlyList<string> Lines()
    {
        var l = new List<string>();
        if (PortalChanged) l.Add("The layer in GratisGIS changed while it was being checked, so this result cannot be trusted. Run the check again.");
        if (PortalVersionUnknown) l.Add("GratisGIS did not give the layer's version on every page, so it cannot be told whether the layer changed while it was being checked. It is not assumed unchanged.");
        if (SourceChanged) l.Add("The source layer changed while it was being checked, so this result cannot be trusted. Run the check again.");
        if (SourceChangeUnknown) l.Add("The source gave nothing to tell whether it changed while it was being checked. Make sure nobody edited it meanwhile; it is not assumed unchanged.");
        l.Add(SourceRows == 0 && PortalRows == 0 ? "Nothing was compared: both layers have no rows." : $"{Matched} of {SourceRows} rows match exactly.");
        if (MatchedWithinTolerance > 0)
            l.Add($"{MatchedWithinTolerance} row(s) match on their values and their shapes match to within 1 cm but not exactly (the largest difference found is {FormatMeters(LargestShapeDifferenceMeters)}).");
        if (Differing.Count > 0) l.Add($"{Differing.Count} row(s) differ.");
        l.AddRange(RowLines());
        if (MissingOnPortal.Count > 0) l.Add($"{MissingOnPortal.Count} row(s) are missing in GratisGIS.");
        if (ExtraOnPortal.Count > 0) l.Add($"{ExtraOnPortal.Count} row(s) are in GratisGIS and not in the source.");
        if (CannotCompare.Count > 0) l.Add($"{CannotCompare.Count} row(s) cannot be compared (a value does not fit, or a shape cannot be hashed). They are not counted as matching.");
        if (ShapeToCheck.Count > 0) l.Add($"{ShapeToCheck.Count} row(s) match on their values and need their shapes checked vertex by vertex.");
        l.AddRange(IgnoredByDesign);
        l.AddRange(NotPartOfCheck());
        l.Add(UndoneEditNote);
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

    /// <param name="layerHasTrueCurves">Required, with no default, so a caller cannot forget it. A layer with true curves cannot be checked until it is known that Pro's export keeps them, so every row is "cannot compare".</param>
    /// <param name="portalVersions">The layer's version from the first and last page of the portal's list. Required.</param>
    /// <param name="sourceMarkers">The source's marker before and after. Required; a marker that is null is reported as unknown.</param>
    /// <param name="ignoredByDesign">Lines for what the check does not see on purpose (<see cref="AdaptNotes.Lines"/>).</param>
    public static ComparisonReport Compare(
        IEnumerable<RowHashPair> source,
        IEnumerable<RowHashPair> portal,
        bool layerHasTrueCurves,
        PortalVersions portalVersions,
        SourceMarkers sourceMarkers,
        IEnumerable<string>? ignoredByDesign = null)
    {
        var src = Index(source, "source");
        var por = Index(portal, "GratisGIS");
        var matched = 0;
        var differing = new List<string>();
        var cannot = new List<string>();
        var shape = new List<string>();
        var why = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var (id, s) in src.OrderBy(k => k.Key, StringComparer.Ordinal))
        {
            if (!por.TryGetValue(id, out var p)) continue;
            // The values first. A row that cannot be compared is reported as that, whatever the other side says.
            if (!RowHashes.Comparable(s.Attr) || !RowHashes.Comparable(p.Attr)) { cannot.Add(id); why[id] = "a value does not fit the comparison on " + (RowHashes.Comparable(s.Attr) ? "the GratisGIS side" : "the source side"); continue; }
            if (!RowHashes.Matches(s.Attr, p.Attr)) { differing.Add(id); why[id] = "its values differ"; continue; }
            if (layerHasTrueCurves) { cannot.Add(id); why[id] = "the layer has true curves, which are not compared yet"; continue; }
            if (!RowHashes.Comparable(s.Geom) || !RowHashes.Comparable(p.Geom)) { shape.Add(id); continue; }
            if (RowHashes.Matches(s.Geom, p.Geom)) matched++;
            else shape.Add(id);
        }
        var missing = src.Keys.Where(k => !por.ContainsKey(k)).OrderBy(k => k, StringComparer.Ordinal).ToList();
        var extra = por.Keys.Where(k => !src.ContainsKey(k)).OrderBy(k => k, StringComparer.Ordinal).ToList();
        return new ComparisonReport(src.Count, por.Count, matched, differing, missing, extra, cannot, shape, (ignoredByDesign ?? Array.Empty<string>()).ToList(),
            portalVersions.Changed, sourceMarkers.Changed, sourceMarkers.Unknown, portalVersions.Unknown)
        { PortalVersion = portalVersions.Unknown || portalVersions.Changed ? null : portalVersions.FirstPage, Reasons = why };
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
