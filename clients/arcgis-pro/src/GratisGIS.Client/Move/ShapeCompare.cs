// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>A shape as plain numbers: its kind (1 a single point, 2 lines, 3 polygons, 4 a multipoint, even of one point) and its parts, each a list of rings (a path for a line, one vertex for a point), each a list of vertices. In source units.</summary>
public sealed record ShapeParts(int Kind, IReadOnlyList<IReadOnlyList<IReadOnlyList<(double X, double Y)>>> Parts);

public enum ShapeOutcome { WithinTolerance, Different, CannotCompare }

/// <param name="MaxDistance">The largest distance between a vertex and the one it is paired with, in ground metres. Null when no vertex could be paired.</param>
public sealed record ShapeResult(ShapeOutcome Outcome, double? MaxDistance, string? Why = null);

/// <summary>
/// The fallback for a row whose two shape hashes differ (or one was refused): the shapes are paired vertex by vertex, in the order each side
/// gives them, and the largest distance is measured. A shape that is the same to within the tolerance is "within tolerance", counted and shown
/// apart from exact matches with the largest distance found. A different number of parts, rings or vertices, or a different order, is never a match
/// by distance alone: the pairing would be a guess. Pure. Distances are in ground metres, measured per vertex pair.
/// </summary>
public static class ShapeCompare
{
    /// <summary>Ground metres between two vertices of a layer in degrees (longitude, latitude), measured at the pair's own latitude: one factor for a whole layer is wrong in one direction or the other.</summary>
    public static double DegreeDistanceMeters((double X, double Y) a, (double X, double Y) b)
    {
        var phi = (a.Y + b.Y) / 2 * Math.PI / 180;
        var mPerDegLat = 111132.92 - 559.82 * Math.Cos(2 * phi) + 1.175 * Math.Cos(4 * phi);
        var mPerDegLon = 111412.84 * Math.Cos(phi) - 93.5 * Math.Cos(3 * phi) + 0.118 * Math.Cos(5 * phi);
        var dx = (b.X - a.X) * mPerDegLon;
        var dy = (b.Y - a.Y) * mPerDegLat;
        return Math.Sqrt(dx * dx + dy * dy);
    }

    /// <summary>Distance in ground metres for a layer in a linear unit: planar, times the metres in one unit.</summary>
    public static Func<(double X, double Y), (double X, double Y), double> Planar(double metersPerUnit) =>
        (a, b) => Math.Sqrt((a.X - b.X) * (a.X - b.X) + (a.Y - b.Y) * (a.Y - b.Y)) * metersPerUnit;

    public static readonly Func<(double X, double Y), (double X, double Y), double> Degrees = DegreeDistanceMeters;

    private static int Vertices(ShapeParts s) => s.Parts.Sum(p => p.Sum(r => r.Count));

    /// <param name="distanceMeters">Ground metres between a vertex and its pair: <see cref="Planar"/> or <see cref="Degrees"/>.</param>
    /// <param name="toleranceMeters">The tolerance in ground metres (0.01 for 1 cm).</param>
    public static ShapeResult Compare(ShapeParts? source, ShapeParts? portal, Func<(double X, double Y), (double X, double Y), double> distanceMeters, double toleranceMeters)
    {
        if (!(toleranceMeters >= 0) || !double.IsFinite(toleranceMeters))
            return new ShapeResult(ShapeOutcome.CannotCompare, null, "the tolerance is not a usable number");
        if (source is null || portal is null)
            return new ShapeResult(ShapeOutcome.CannotCompare, null, "one side has no shape");
        // An empty shape is not a position: it never matches a missing one, or another empty one, by distance.
        if (Vertices(source) == 0 || Vertices(portal) == 0)
            return new ShapeResult(ShapeOutcome.CannotCompare, null, "a shape has no vertices");
        if (source.Kind != portal.Kind) return new ShapeResult(ShapeOutcome.Different, null, $"the kind of shape differs ({source.Kind} against {portal.Kind})");
        if (source.Parts.Count != portal.Parts.Count) return new ShapeResult(ShapeOutcome.Different, null, $"the number of parts differs ({source.Parts.Count} against {portal.Parts.Count})");
        double max = 0;
        var paired = false;
        for (var p = 0; p < source.Parts.Count; p++)
        {
            var a = source.Parts[p];
            var b = portal.Parts[p];
            if (a.Count != b.Count) return new ShapeResult(ShapeOutcome.Different, null, $"part {p + 1} has {a.Count} ring(s) in the source and {b.Count} in GratisGIS");
            for (var r = 0; r < a.Count; r++)
            {
                if (a[r].Count != b[r].Count)
                    return new ShapeResult(ShapeOutcome.Different, null, $"ring {r + 1} of part {p + 1} has {a[r].Count} vertices in the source and {b[r].Count} in GratisGIS");
                for (var v = 0; v < a[r].Count; v++)
                {
                    var (ax, ay) = a[r][v];
                    var (bx, by) = b[r][v];
                    if (!double.IsFinite(ax) || !double.IsFinite(ay) || !double.IsFinite(bx) || !double.IsFinite(by))
                        return new ShapeResult(ShapeOutcome.CannotCompare, null, $"a vertex of ring {r + 1} of part {p + 1} is not a number");
                    var d = distanceMeters((ax, ay), (bx, by));
                    if (!double.IsFinite(d)) return new ShapeResult(ShapeOutcome.CannotCompare, null, "a distance is not a number");
                    paired = true;
                    if (d > max) max = d;
                }
            }
        }
        if (!paired) return new ShapeResult(ShapeOutcome.CannotCompare, null, "no vertices were paired");
        return max <= toleranceMeters
            ? new ShapeResult(ShapeOutcome.WithinTolerance, max)
            : new ShapeResult(ShapeOutcome.Different, max, "a vertex is further from its pair than the tolerance");
    }
}

/// <summary>The shape results of many rows, added to a report.</summary>
public static class ShapeCheck
{
    /// <summary>
    /// Settles the rows a report left waiting for their shape. A row within tolerance joins "matched within tolerance" and is not counted as an exact
    /// match; a different one is differing; one that cannot be compared stays so; a row with no result stays waiting. The largest distance found anywhere is kept.
    /// </summary>
    public static ComparisonReport Apply(ComparisonReport report, IReadOnlyDictionary<string, ShapeResult> results)
    {
        var within = report.MatchedWithinTolerance;
        var differing = report.Differing.ToList();
        var cannot = report.CannotCompare.ToList();
        var waiting = new List<string>();
        var why = report.Reasons.ToDictionary(k => k.Key, k => k.Value, StringComparer.Ordinal);
        double? largest = report.LargestShapeDifferenceMeters;
        foreach (var id in report.ShapeToCheck)
        {
            if (!results.TryGetValue(id, out var r)) { waiting.Add(id); continue; }
            if (r.MaxDistance is { } d)
            {
                var m = d;
                if (largest is null || m > largest) largest = m;
            }
            switch (r.Outcome)
            {
                case ShapeOutcome.WithinTolerance: within++; break;
                case ShapeOutcome.Different: differing.Add(id); why[id] = "its shape differs: " + (r.Why ?? "a vertex is further from its pair than the tolerance") + (r.MaxDistance is { } md ? $" (largest distance {FormatCm(md)})" : ""); break;
                default: cannot.Add(id); why[id] = "its shape cannot be compared: " + (r.Why ?? "no reason was given"); break;
            }
        }
        return report with
        {
            ShapeToCheck = waiting,
            Differing = differing.OrderBy(x => x, StringComparer.Ordinal).ToList(),
            CannotCompare = cannot.OrderBy(x => x, StringComparer.Ordinal).ToList(),
            MatchedWithinTolerance = within,
            LargestShapeDifferenceMeters = largest,
            Reasons = why,
        };
    }

    private static string FormatCm(double m) => m < 0.001 ? "under 1 mm" : $"{m * 100:0.0} cm";
}
