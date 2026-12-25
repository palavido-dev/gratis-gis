// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class ShapeFallbackTests
{
    private static string H(char c) => new string(c, 64);
    private static JsonElement J(string json) => JsonDocument.Parse(json).RootElement.Clone();
    private static readonly Func<(double X, double Y), (double X, double Y), double> M = ShapeCompare.Planar(1);

    private static ShapeParts Pt(double x, double y) => new(1, new[] { (IReadOnlyList<IReadOnlyList<(double X, double Y)>>)new List<IReadOnlyList<(double X, double Y)>> { new List<(double X, double Y)> { (x, y) } } });

    private sealed class Reader : IShapeReader
    {
        public readonly Dictionary<string, ShapeRead> Shapes = new();
        public readonly List<string> Asked = new();
        public Exception? Fail;
        public Task<ShapeRead> ReadAsync(string id, CancellationToken ct)
        {
            ct.ThrowIfCancellationRequested();
            Asked.Add(id);
            if (Fail is not null) throw Fail;
            return Task.FromResult(Shapes.TryGetValue(id, out var s) ? s : new ShapeRead(null, "no such row"));
        }
    }

    // ==== reading the portal's shape from GeoJSON ====

    [Fact]
    public void GeoJson_shapes_read_into_the_layout_the_comparison_uses()
    {
        var pt = ShapeGeoJson.Parse(J("{\"type\":\"Point\",\"coordinates\":[1.5,2.5]}")).Shape!;
        Assert.Equal(1, pt.Kind);
        Assert.Equal((1.5, 2.5), pt.Parts.Single().Single().Single());

        var multi = ShapeGeoJson.Parse(J("{\"type\":\"MultiPoint\",\"coordinates\":[[0,0],[1,1]]}")).Shape!;
        Assert.Equal(2, multi.Parts.Count);

        var line = ShapeGeoJson.Parse(J("{\"type\":\"LineString\",\"coordinates\":[[0,0],[1,1],[2,0]]}")).Shape!;
        Assert.Equal(2, line.Kind);
        Assert.Equal(3, line.Parts.Single().Single().Count);

        var poly = ShapeGeoJson.Parse(J("{\"type\":\"Polygon\",\"coordinates\":[[[0,0],[4,0],[4,4],[0,0]],[[1,1],[2,1],[2,2],[1,1]]]}")).Shape!;
        Assert.Equal(3, poly.Kind);
        Assert.Equal(2, poly.Parts.Single().Count);   // outer ring then the hole

        var mp = ShapeGeoJson.Parse(J("{\"type\":\"MultiPolygon\",\"coordinates\":[[[[0,0],[4,0],[4,4],[0,0]]],[[[9,9],[10,9],[10,10],[9,9]]]]}")).Shape!;
        Assert.Equal(2, mp.Parts.Count);
    }

    [Theory]
    [InlineData("null")]
    [InlineData("{}")]
    [InlineData("{\"type\":\"Point\"}")]
    [InlineData("{\"type\":\"Point\",\"coordinates\":[1]}")]
    [InlineData("{\"type\":\"Point\",\"coordinates\":[1,2,3]}")]
    [InlineData("{\"type\":\"Point\",\"coordinates\":[\"a\",\"b\"]}")]
    [InlineData("{\"type\":\"LineString\",\"coordinates\":[[0,0],[1,1,5]]}")]
    [InlineData("{\"type\":\"GeometryCollection\",\"coordinates\":[]}")]
    [InlineData("{\"type\":\"Polygon\",\"coordinates\":[[1,2]]}")]
    public void A_shape_that_is_missing_has_z_or_m_or_is_not_understood_gives_a_reason_and_no_shape(string json)
    {
        var r = ShapeGeoJson.Parse(J(json));
        Assert.Null(r.Shape);
        Assert.False(string.IsNullOrWhiteSpace(r.Why));
    }

    // ==== the fallback ====

    [Fact]
    public async Task Each_row_is_read_on_both_sides_and_settled_by_distance()
    {
        var src = new Reader(); var por = new Reader();
        src.Shapes["a"] = new ShapeRead(Pt(0, 0)); por.Shapes["a"] = new ShapeRead(Pt(0.004, 0));
        src.Shapes["b"] = new ShapeRead(Pt(0, 0)); por.Shapes["b"] = new ShapeRead(Pt(0.5, 0));
        var r = await new ShapeFallback(src, por, M, 0.01).CheckAsync(new[] { "b", "a" }, default);
        Assert.Equal(ShapeOutcome.WithinTolerance, r["a"].Outcome);
        Assert.Equal(ShapeOutcome.Different, r["b"].Outcome);
        Assert.Equal(new[] { "a", "b" }, src.Asked);   // in id order, so a run is repeatable
    }

    [Fact]
    public async Task A_missing_shape_or_a_failed_read_is_cannot_compare_with_the_reason()
    {
        var src = new Reader(); var por = new Reader();
        src.Shapes["a"] = new ShapeRead(null, "the row has no shape"); por.Shapes["a"] = new ShapeRead(Pt(0, 0));
        src.Shapes["b"] = new ShapeRead(Pt(0, 0)); por.Shapes["b"] = new ShapeRead(null, "the shape has Z or M values, which are not compared");
        var r = await new ShapeFallback(src, por, M, 0.01).CheckAsync(new[] { "a", "b" }, default);
        Assert.Equal(ShapeOutcome.CannotCompare, r["a"].Outcome);
        Assert.Contains("the source", r["a"].Why);
        Assert.Contains("GratisGIS", r["b"].Why);
        Assert.Contains("Z or M", r["b"].Why);

        src.Fail = new InvalidOperationException("the export is closed");
        var failed = await new ShapeFallback(src, por, M, 0.01).CheckAsync(new[] { "a" }, default);
        Assert.Equal(ShapeOutcome.CannotCompare, failed["a"].Outcome);
        Assert.Contains("the export is closed", failed["a"].Why);
    }

    [Fact]
    public async Task A_cancel_stops_the_run_and_is_not_a_result()
    {
        var src = new Reader(); var por = new Reader();
        using var cts = new CancellationTokenSource();
        cts.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => new ShapeFallback(src, por, M, 0.01).CheckAsync(new[] { "a" }, cts.Token));
        src.Fail = new OperationCanceledException();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => new ShapeFallback(src, por, M, 0.01).CheckAsync(new[] { "a" }, default));
    }

    [Fact]
    public async Task Rows_beyond_the_limit_are_not_answered_and_stay_waiting_in_the_report()
    {
        var src = new Reader(); var por = new Reader();
        foreach (var id in new[] { "a", "b", "c" }) { src.Shapes[id] = new ShapeRead(Pt(0, 0)); por.Shapes[id] = new ShapeRead(Pt(0, 0)); }
        var fallback = new ShapeFallback(src, por, M, 0.01, maxRows: 2);
        var results = await fallback.CheckAsync(new[] { "a", "b", "c" }, default);
        Assert.Equal(2, results.Count);
        Assert.Equal(2, src.Asked.Count);

        var rep = RowComparison.Compare(
            new[] { new RowHashPair("a", H('1'), H('a')), new RowHashPair("b", H('2'), H('a')), new RowHashPair("c", H('3'), H('a')) },
            new[] { new RowHashPair("a", H('1'), H('x')), new RowHashPair("b", H('2'), H('x')), new RowHashPair("c", H('3'), H('x')) },
            false, new PortalVersions(1, 1), new SourceMarkers("m", "m"));
        var done = ShapeCheck.Apply(rep, results);
        Assert.Equal(new[] { "c" }, done.ShapeToCheck);
        Assert.Equal(2, done.MatchedWithinTolerance);
        Assert.False(done.AllMatch);
    }

    // ==== the report of rows that do not match ====

    [Fact]
    public void The_report_names_the_rows_that_differ_with_the_reason_and_stops_at_ten()
    {
        var src = Enumerable.Range(0, 12).Select(n => new RowHashPair("r" + n.ToString("00"), H('1'), H('a'))).ToList();
        var por = Enumerable.Range(0, 12).Select(n => new RowHashPair("r" + n.ToString("00"), H('2'), H('a'))).ToList();
        var rep = RowComparison.Compare(src, por, false, new PortalVersions(1, 1), new SourceMarkers("m", "m"));
        var lines = rep.RowLines();
        Assert.Equal(11, lines.Count);
        Assert.Equal("Row r00: its values differ.", lines[0]);
        Assert.Equal("And 2 more rows.", lines[^1]);
        Assert.Contains("Row r00: its values differ.", rep.Lines());
    }

    [Fact]
    public void Missing_extra_and_unfit_rows_are_named_too_and_a_matching_layer_has_no_row_lines()
    {
        var rep = RowComparison.Compare(
            new[] { new RowHashPair("a", H('1'), H('a')), new RowHashPair("b", H('1'), H('a')) },
            new[] { new RowHashPair("a", H('1'), H('a')), new RowHashPair("z", H('1'), H('a')) },
            false, new PortalVersions(1, 1), new SourceMarkers("m", "m"));
        Assert.Contains("Row b: it is in the source and missing in GratisGIS.", rep.RowLines());
        Assert.Contains("Row z: it is in GratisGIS and not in the source.", rep.RowLines());

        var ok = RowComparison.Compare(new[] { new RowHashPair("a", H('1'), H('a')) }, new[] { new RowHashPair("a", H('1'), H('a')) }, false, new PortalVersions(1, 1), new SourceMarkers("m", "m"));
        Assert.Empty(ok.RowLines());
    }

    [Fact]
    public async Task A_shape_that_differs_says_why_and_how_far()
    {
        var src = new Reader(); var por = new Reader();
        src.Shapes["a"] = new ShapeRead(Pt(0, 0)); por.Shapes["a"] = new ShapeRead(Pt(0.5, 0));
        src.Shapes["b"] = new ShapeRead(null, "the row has no shape"); por.Shapes["b"] = new ShapeRead(Pt(0, 0));
        var rep = RowComparison.Compare(
            new[] { new RowHashPair("a", H('1'), H('a')), new RowHashPair("b", H('1'), H('a')) },
            new[] { new RowHashPair("a", H('1'), H('x')), new RowHashPair("b", H('1'), H('x')) },
            false, new PortalVersions(1, 1), new SourceMarkers("m", "m"));
        var done = ShapeCheck.Apply(rep, await new ShapeFallback(src, por, M, 0.01).CheckAsync(rep.ShapeToCheck, default));
        var lines = done.RowLines();
        Assert.Contains(lines, l => l.StartsWith("Row a: its shape differs") && l.Contains("50.0 cm"));
        Assert.Contains(lines, l => l.StartsWith("Row b: its shape cannot be compared") && l.Contains("the source"));
    }
}
