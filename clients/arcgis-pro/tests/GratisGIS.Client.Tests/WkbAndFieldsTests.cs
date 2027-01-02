// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class WkbAndFieldsTests
{
    private static readonly Grid G = new(-400, -400, 1e-9);
    private static IReadOnlyList<(double X, double Y)> R(params (double, double)[] v) => v;

    private static string H(double x, double y) { var (sx, sy) = WkbWriter.Snap(G, x, y); return RowHash.HashGeometry(WkbWriter.Point(sx, sy), G).Geom; }

    [Fact]
    public void A_point_off_the_grid_is_refused_until_it_is_snapped()
    {
        Assert.Equal(RowHashes.Refused, RowHash.HashGeometry(WkbWriter.Point(-77.5 + 4.9e-10, 38.9), G).Geom);
        Assert.NotEqual(RowHashes.Refused, H(-77.5 + 4.9e-10, 38.9));
    }

    [Fact]
    public void Snapping_takes_vertices_inside_a_cell_to_the_same_hash_and_vertices_in_another_cell_to_another()
    {
        Assert.Equal(H(-77.5, 38.9), H(-77.5 + 1e-10, 38.9));
        Assert.NotEqual(H(-77.5, 38.9), H(-77.5 + 3e-9, 38.9));
    }

    [Fact]
    public void Lines_and_multipoints_are_readable()
    {
        Assert.NotEqual(RowHashes.Refused, RowHash.HashGeometry(WkbWriter.MultiLine(new[] { R((0, 0), (1, 1)), R((2, 2), (3, 3)) }), new Grid(-1, -1, 1)).Geom);
        Assert.NotEqual(RowHashes.Refused, RowHash.HashGeometry(WkbWriter.MultiPoint(R((0, 0), (1, 1))), G).Geom);
    }

    [Fact]
    public void A_polygon_with_a_hole_differs_from_the_same_rings_all_exterior_and_holes_can_go_in_any_exterior()
    {
        var outer = R((0, 0), (0, 10), (10, 10), (10, 0), (0, 0));
        var hole = R((2, 2), (4, 2), (4, 4), (2, 4), (2, 2));
        var withHole = WkbWriter.MultiPolygon(new[] { (outer, false), (hole, true) })!;
        var bothExterior = WkbWriter.MultiPolygon(new[] { (outer, false), (hole, false) })!;
        Assert.NotEqual(RowHash.HashGeometry(withHole, G).Geom, RowHash.HashGeometry(bothExterior, G).Geom);

        var other = R((20, 20), (20, 30), (30, 30), (30, 20), (20, 20));
        var a = WkbWriter.MultiPolygon(new[] { (outer, false), (other, false), (hole, true) })!;
        var b = WkbWriter.MultiPolygon(new[] { (other, false), (hole, true), (outer, false) })!;
        Assert.Equal(RowHash.HashGeometry(a, G).Geom, RowHash.HashGeometry(b, G).Geom);
    }

    [Fact]
    public void Holes_with_no_exterior_cannot_be_written()
    {
        Assert.Null(WkbWriter.MultiPolygon(new[] { (R((0, 0), (1, 0), (1, 1), (0, 0)), true) }));
        Assert.Null(WkbWriter.MultiPolygon(Array.Empty<(IReadOnlyList<(double X, double Y)>, bool)>()));
    }

    [Fact]
    public void Fields_are_planned_by_kind_and_what_is_left_out_is_named()
    {
        var plan = CheckFields.Plan(new (string, FieldKind)[]
        {
            ("OBJECTID", FieldKind.ObjectId), ("GlobalID", FieldKind.GlobalId), ("Name", FieldKind.Text), ("N", FieldKind.Integer),
            ("Area", FieldKind.Double), ("Built", FieldKind.Date), ("Pic", FieldKind.Blob), ("Shape_Length", FieldKind.Double),
        }, new[] { "shape_length" });
        Assert.Equal(new[] { "Area", "Built", "N", "Name" }, plan.Kinds.Keys.OrderBy(k => k, StringComparer.Ordinal));
        Assert.Equal(HashKind.DateTime, plan.Kinds["Built"]);
        Assert.Equal(new[] { "Pic", "Shape_Length" }, plan.LeftOut.OrderBy(k => k, StringComparer.Ordinal));
    }
}
