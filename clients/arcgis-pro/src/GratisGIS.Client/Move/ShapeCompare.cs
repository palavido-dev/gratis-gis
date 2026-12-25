// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>A shape as plain numbers: its kind (1 points, 2 lines, 3 polygons) and its parts, each a list of rings (a path for a line, one vertex for a point), each a list of vertices. In source units.</summary>
public sealed record ShapeParts(int Kind, IReadOnlyList<IReadOnlyList<IReadOnlyList<(double X, double Y)>>> Parts);

public enum ShapeOutcome { WithinTolerance, Different, CannotCompare }

/// <param name="MaxDistance">The largest distance between a vertex and the one it is paired with, in source units. Null when no vertex could be paired.</param>
public sealed record ShapeResult(ShapeOutcome Outcome, double? MaxDistance, string? Why = null);

/// <summary>
/// The fallback for a row whose two shape hashes differ (or one was refused): the shapes are paired vertex by vertex, in the order each side
/// gives them, and the largest distance is measured. A shape that is the same to within the tolerance is "within tolerance", counted and shown
/// apart from exact matches with the largest distance found. A different number of parts, rings or vertices, or a different order, is never a match
/// by distance alone: the pairing would be a guess. Pure; the inverse transformation into source units is done by the caller.
/// </summary>
public static class ShapeCompare
{
    /// <param name="toleranceUnits">The tolerance in source units (1 cm is 0.01 divided by the metres in one source unit).</param>
    public static ShapeResult Compare(ShapeParts source, ShapeParts portal, double toleranceUnits)
    {
        if (!(toleranceUnits >= 0) || !double.IsFinite(toleranceUnits))
            return new ShapeResult(ShapeOutcome.CannotCompare, null, "the tolerance is not a usable number");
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
                    var d = Math.Sqrt((ax - bx) * (ax - bx) + (ay - by) * (ay - by));
                    paired = true;
                    if (d > max) max = d;
                }
            }
        }
        if (!paired) return new ShapeResult(ShapeOutcome.WithinTolerance, 0);
        return max <= toleranceUnits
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
    public static ComparisonReport Apply(ComparisonReport report, IReadOnlyDictionary<string, ShapeResult> results, double metersPerSourceUnit)
    {
        var within = report.MatchedWithinTolerance;
        var differing = report.Differing.ToList();
        var cannot = report.CannotCompare.ToList();
        var waiting = new List<string>();
        double? largest = report.LargestShapeDifferenceMeters;
        foreach (var id in report.ShapeToCheck)
        {
            if (!results.TryGetValue(id, out var r)) { waiting.Add(id); continue; }
            if (r.MaxDistance is { } d)
            {
                var m = d * metersPerSourceUnit;
                if (largest is null || m > largest) largest = m;
            }
            switch (r.Outcome)
            {
                case ShapeOutcome.WithinTolerance: within++; break;
                case ShapeOutcome.Different: differing.Add(id); break;
                default: cannot.Add(id); break;
            }
        }
        return report with
        {
            ShapeToCheck = waiting,
            Differing = differing.OrderBy(x => x, StringComparer.Ordinal).ToList(),
            CannotCompare = cannot.OrderBy(x => x, StringComparer.Ordinal).ToList(),
            MatchedWithinTolerance = within,
            LargestShapeDifferenceMeters = largest,
        };
    }
}
