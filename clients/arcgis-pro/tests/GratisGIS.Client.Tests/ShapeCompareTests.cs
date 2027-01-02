// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;

namespace GratisGIS.Client.Tests;

public class ShapeCompareTests
{
    // 1 cm in a source that is in metres.
    private const double Tol = 0.01;
    private static readonly Func<(double X, double Y), (double X, double Y), double> M = ShapeCompare.Planar(1);

    private static ShapeParts Line(params (double X, double Y)[] v) => new(2, new[] { (IReadOnlyList<IReadOnlyList<(double X, double Y)>>)new List<IReadOnlyList<(double X, double Y)>> { v } });
    private static ShapeParts Poly(params (double, double)[][] rings) => new(3, new[] { (IReadOnlyList<IReadOnlyList<(double X, double Y)>>)rings.Select(r => (IReadOnlyList<(double X, double Y)>)r).ToList() });
    private static ShapeParts Pt(double x, double y) => new(1, new[] { (IReadOnlyList<IReadOnlyList<(double X, double Y)>>)new List<IReadOnlyList<(double X, double Y)>> { new List<(double X, double Y)> { (x, y) } } });

    private static readonly (double, double)[] Square = { (0, 0), (10, 0), (10, 10), (0, 10), (0, 0) };

    [Fact]
    public void A_shape_off_by_less_than_a_centimetre_is_within_tolerance_and_reports_the_largest_distance()
    {
        var moved = new (double, double)[] { (0.003, 0), (10, 0.004), (10, 10), (0, 10), (0.003, 0) };
        var r = ShapeCompare.Compare(Poly(Square), Poly(moved), M, Tol);
        Assert.Equal(ShapeOutcome.WithinTolerance, r.Outcome);
        Assert.Equal(0.004, r.MaxDistance!.Value, 6);
    }

    [Fact]
    public void A_vertex_a_centimetre_and_a_bit_away_is_different_and_the_distance_is_given()
    {
        var far = new (double, double)[] { (0, 0), (10, 0), (10, 10.011), (0, 10), (0, 0) };
        var r = ShapeCompare.Compare(Poly(Square), Poly(far), M, Tol);
        Assert.Equal(ShapeOutcome.Different, r.Outcome);
        Assert.Equal(0.011, r.MaxDistance!.Value, 6);
    }

    [Fact]
    public void Exactly_the_tolerance_is_within_it()
    {
        Assert.Equal(ShapeOutcome.WithinTolerance, ShapeCompare.Compare(Pt(0, 0), Pt(0.01, 0), M, Tol).Outcome);
    }

    [Fact]
    public void A_different_number_of_vertices_is_never_a_match_by_distance_however_close()
    {
        var extra = new (double, double)[] { (0, 0), (5, 0), (10, 0), (10, 10), (0, 10), (0, 0) }; // a vertex added on an edge: the same outline
        var r = ShapeCompare.Compare(Poly(Square), Poly(extra), M, Tol);
        Assert.Equal(ShapeOutcome.Different, r.Outcome);
        Assert.Contains("vertices", r.Why);
    }

    [Fact]
    public void A_different_number_of_parts_or_rings_is_never_a_match()
    {
        var two = new ShapeParts(3, new[] { Poly(Square).Parts[0], Poly(Square).Parts[0] });
        Assert.Equal(ShapeOutcome.Different, ShapeCompare.Compare(Poly(Square), two, M, Tol).Outcome);
        var hole = new (double, double)[] { (2, 2), (2, 4), (4, 4), (2, 2) };
        var r = ShapeCompare.Compare(Poly(Square), Poly(Square, hole), M, Tol);
        Assert.Equal(ShapeOutcome.Different, r.Outcome);
        Assert.Contains("ring", r.Why);
    }

    [Fact]
    public void A_different_ring_order_is_never_a_match_even_when_the_rings_are_close()
    {
        var a = new (double, double)[] { (0, 0), (1, 0), (1, 1), (0, 0) };
        var b = new (double, double)[] { (0.001, 0), (1, 0.001), (1, 1), (0.001, 0) };
        // The same two rings in the other order: each vertex is paired with the other ring's, far apart.
        Assert.Equal(ShapeOutcome.WithinTolerance, ShapeCompare.Compare(Poly(a, Square), Poly(b, Square), M, Tol).Outcome);
        var swapped = ShapeCompare.Compare(Poly(a, Square), Poly(Square, a), M, Tol);
        Assert.NotEqual(ShapeOutcome.WithinTolerance, swapped.Outcome);
    }

    [Fact]
    public void A_ring_started_at_another_vertex_is_not_matched_by_distance()
    {
        var turned = new (double, double)[] { (10, 0), (10, 10), (0, 10), (0, 0), (10, 0) };
        Assert.NotEqual(ShapeOutcome.WithinTolerance, ShapeCompare.Compare(Poly(Square), Poly(turned), M, Tol).Outcome);
    }

    [Fact]
    public void A_different_kind_of_shape_is_different_and_a_vertex_that_is_not_a_number_cannot_be_compared()
    {
        Assert.Equal(ShapeOutcome.Different, ShapeCompare.Compare(Pt(0, 0), Line((0, 0), (1, 1)), M, Tol).Outcome);
        Assert.Equal(ShapeOutcome.CannotCompare, ShapeCompare.Compare(Pt(0, 0), Pt(double.NaN, 0), M, Tol).Outcome);
        Assert.Equal(ShapeOutcome.CannotCompare, ShapeCompare.Compare(Pt(0, 0), Pt(0, 0), M, double.NaN).Outcome);
    }

    // ---- in the report

    private static string H(char c) => new string(c, 64);

    [Fact]
    public void Rows_within_tolerance_are_counted_apart_from_exact_matches_with_the_largest_distance_and_all_match_still_holds()
    {
        var src = new[] { new RowHashPair("a", H('1'), H('a')), new RowHashPair("b", H('2'), H('b')), new RowHashPair("c", H('3'), H('c')) };
        var por = new[] { new RowHashPair("a", H('1'), H('a')), new RowHashPair("b", H('2'), H('x')), new RowHashPair("c", H('3'), H('y')) };
        var rep = RowComparison.Compare(src, por, false, new PortalVersions(1, 1), new SourceMarkers("m", "m"));
        Assert.Equal(1, rep.Matched);
        Assert.Equal(new[] { "b", "c" }, rep.ShapeToCheck);
        Assert.False(rep.AllMatch);
        var done = ShapeCheck.Apply(rep, new Dictionary<string, ShapeResult>
        {
            ["b"] = new(ShapeOutcome.WithinTolerance, 0.004),
            ["c"] = new(ShapeOutcome.WithinTolerance, 0.008),
        });
        Assert.Equal(1, done.Matched);                    // exact matches are not inflated
        Assert.Equal(2, done.MatchedWithinTolerance);
        Assert.Equal(0.008, done.LargestShapeDifferenceMeters!.Value, 6);
        Assert.True(done.AllMatch);
        Assert.Contains(done.Lines(), l => l.StartsWith("1 of 3 rows match exactly."));
        Assert.Contains(done.Lines(), l => l.Contains("2 row(s) match on their values") && l.Contains("0.8 cm"));
    }

    [Fact]
    public void A_row_that_is_different_or_has_no_result_blocks_all_match()
    {
        var src = new[] { new RowHashPair("a", H('1'), H('a')), new RowHashPair("b", H('2'), H('b')), new RowHashPair("c", H('3'), H('c')) };
        var por = new[] { new RowHashPair("a", H('1'), H('x')), new RowHashPair("b", H('2'), H('y')), new RowHashPair("c", H('3'), H('z')) };
        var rep = RowComparison.Compare(src, por, false, new PortalVersions(1, 1), new SourceMarkers("m", "m"));
        var done = ShapeCheck.Apply(rep, new Dictionary<string, ShapeResult>
        {
            ["a"] = new(ShapeOutcome.WithinTolerance, 0.001),
            ["b"] = new(ShapeOutcome.Different, 0.5, "far"),
        });
        Assert.False(done.AllMatch);
        Assert.Equal(new[] { "b" }, done.Differing);
        Assert.Equal(new[] { "c" }, done.ShapeToCheck);   // no result: still waiting, never assumed fine
        Assert.Equal(1, done.MatchedWithinTolerance);
    }

    [Fact]
    public void Distances_are_given_in_metres_whatever_the_source_unit_is()
    {
        var rep = RowComparison.Compare(new[] { new RowHashPair("a", H('1'), H('a')) }, new[] { new RowHashPair("a", H('1'), H('b')) }, false, new PortalVersions(1, 1), new SourceMarkers("m", "m"));
        // A source in US survey feet: 0.03 ft is about 0.9 cm.
        var ft = ShapeCompare.Planar(1200.0 / 3937.0);
        var r = ShapeCompare.Compare(Pt(0, 0), Pt(0.03, 0), ft, Tol);
        Assert.Equal(ShapeOutcome.WithinTolerance, r.Outcome);
        var done = ShapeCheck.Apply(rep, new Dictionary<string, ShapeResult> { ["a"] = r });
        Assert.Equal(0.03 * 1200.0 / 3937.0, done.LargestShapeDifferenceMeters!.Value, 9);
    }

    [Fact]
    public void A_shape_the_hash_refused_is_measured_by_this_fallback_and_never_matches_by_default()
    {
        var rep = RowComparison.Compare(new[] { new RowHashPair("a", H('1'), RowHashes.Refused) }, new[] { new RowHashPair("a", H('1'), RowHashes.Refused) }, false, new PortalVersions(1, 1), new SourceMarkers("m", "m"));
        Assert.Equal(new[] { "a" }, rep.ShapeToCheck);
        Assert.Equal(0, rep.Matched);
        Assert.False(rep.AllMatch);
    }

    [Theory]
    [InlineData(0.0)]
    [InlineData(45.0)]
    [InlineData(70.0)]
    public void In_degrees_each_vertex_pair_is_measured_in_ground_metres_at_its_own_latitude(double lat)
    {
        // 0.5 cm north: the same distance everywhere.
        var northM = 0.005;
        var dLat = northM / 111132.0;
        Assert.Equal(northM, ShapeCompare.DegreeDistanceMeters((10, lat), (10, lat + dLat)), 4);
        // 0.5 cm east: a degree of longitude is shorter by cos(lat).
        var dLon = 0.005 / (111412.84 * Math.Cos(lat * Math.PI / 180));
        var east = ShapeCompare.DegreeDistanceMeters((10, lat), (10 + dLon, lat));
        Assert.InRange(east, 0.0049, 0.0051);
        // Both are within a centimetre, and 1.5 cm east is not, at any latitude.
        Assert.Equal(ShapeOutcome.WithinTolerance, ShapeCompare.Compare(Pt(10, lat), Pt(10 + dLon, lat), ShapeCompare.Degrees, Tol).Outcome);
        Assert.Equal(ShapeOutcome.Different, ShapeCompare.Compare(Pt(10, lat), Pt(10 + 3 * dLon, lat), ShapeCompare.Degrees, Tol).Outcome);
        Assert.Equal(ShapeOutcome.WithinTolerance, ShapeCompare.Compare(Pt(10, lat), Pt(10, lat + dLat), ShapeCompare.Degrees, Tol).Outcome);
        Assert.Equal(ShapeOutcome.Different, ShapeCompare.Compare(Pt(10, lat), Pt(10, lat + 3 * dLat), ShapeCompare.Degrees, Tol).Outcome);
    }

    [Fact]
    public void A_polygon_spanning_latitudes_uses_each_vertexs_own_latitude()
    {
        // The same eastward shift of 0.9 cm at the equator is 3 cm of longitude-degrees at 70 degrees: the far vertex is the one that decides.
        var dLonEq = 0.009 / 111412.84;
        var a = new (double, double)[] { (0, 0), (0.001, 0), (0.001, 70), (0, 0) };
        var b = new (double, double)[] { (dLonEq, 0), (0.001 + dLonEq, 0), (0.001 + dLonEq, 70), (dLonEq, 0) };
        var r = ShapeCompare.Compare(Poly(a), Poly(b), ShapeCompare.Degrees, Tol);
        // At 70 degrees the same degrees are only about 0.9 * cos(70) cm, so every vertex is within a centimetre and the largest is at the equator.
        Assert.Equal(ShapeOutcome.WithinTolerance, r.Outcome);
        Assert.Equal(0.009, r.MaxDistance!.Value, 4);
    }

    [Fact]
    public void An_empty_shape_never_matches_a_missing_one_or_another_empty_one_by_distance()
    {
        var empty = new ShapeParts(3, Array.Empty<IReadOnlyList<IReadOnlyList<(double X, double Y)>>>());
        Assert.Equal(ShapeOutcome.CannotCompare, ShapeCompare.Compare(empty, null, M, Tol).Outcome);
        Assert.Equal(ShapeOutcome.CannotCompare, ShapeCompare.Compare(null, empty, M, Tol).Outcome);
        Assert.Equal(ShapeOutcome.CannotCompare, ShapeCompare.Compare(empty, empty, M, Tol).Outcome);
        Assert.Equal(ShapeOutcome.CannotCompare, ShapeCompare.Compare(empty, Poly(Square), M, Tol).Outcome);
    }
}
