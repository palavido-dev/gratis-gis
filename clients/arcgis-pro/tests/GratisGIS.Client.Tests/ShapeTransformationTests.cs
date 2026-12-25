// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class ShapeTransformationTests
{
    [Fact]
    public void The_text_holds_both_systems_in_order_and_the_whole_step()
    {
        Assert.Equal("26917 to 4326, {\"wkid\":1252}", ShapeTransformation.Format(26917, 4326, " {\"wkid\":1252} "));
        Assert.NotEqual(ShapeTransformation.Format(26917, 4326, "{\"wkid\":1252}"), ShapeTransformation.Format(4326, 26917, "{\"wkid\":1252}"));
    }

    [Fact]
    public void No_step_is_written_as_such_and_is_recognised()
    {
        var t = ShapeTransformation.Format(2236, 4326, null);
        Assert.Equal("no datum step, 2236 to 4326", t);
        Assert.True(ShapeTransformation.IsNoStep(t));
        Assert.False(ShapeTransformation.IsNoStep(ShapeTransformation.Format(2236, 4326, "{}")));
        Assert.False(ShapeTransformation.IsNoStep(null));
        Assert.Equal("no datum step, unknown to 4326", ShapeTransformation.Format(null, 4326, ""));
    }

    [Theory]
    [InlineData(3857, 102100, true)]
    [InlineData(102113, 3857, false)]
    [InlineData(102113, 102100, false)]
    [InlineData(102113, 102113, true)]
    [InlineData(4326, 4326, true)]
    [InlineData(4326, 4269, false)]
    [InlineData(0, 0, false)]
    public void The_same_system_under_its_old_and_new_ids_is_the_same_and_nothing_unknown_is(int a, int b, bool same) =>
        Assert.Equal(same, ShapeTransformation.SameWkid(a, b));

    [Fact]
    public void A_missing_id_is_never_the_same()
    {
        Assert.False(ShapeTransformation.SameWkid(null, null));
        Assert.False(ShapeTransformation.SameWkid(4326, null));
    }
}
