// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;
using GratisGIS.Client;
using Xunit;

namespace GratisGIS.Client.Tests;

public class MapColorTests
{
    private static JsonElement J(string s) => JsonDocument.Parse(s).RootElement.Clone();
    private const string Style = "\"style\":{\"point\":{\"color\":\"#ff0000\",\"radius\":6,\"strokeColor\":\"#ffffff\",\"strokeWidth\":2},\"line\":{\"color\":\"#00ff00\",\"width\":3},\"polygon\":{\"fillColor\":\"rgba(0,0,255,0.4)\",\"fillOpacity\":0.5,\"strokeColor\":\"#000\",\"strokeWidth\":1}}";

    [Theory]
    [InlineData("#f00", 255, 0, 0, 1.0)]
    [InlineData("#00ff0080", 0, 255, 0, 0.502)]
    [InlineData("rgb(1, 2, 3)", 1, 2, 3, 1.0)]
    [InlineData("rgba(10,20,30,0.25)", 10, 20, 30, 0.25)]
    public void Colors_are_read_in_the_forms_the_portal_writes(string text, int r, int g, int b, double a)
    {
        var c = Rgba.Parse(text)!;
        Assert.Equal((r, g, b), (c.R, c.G, c.B));
        Assert.Equal(a, c.A, 3);
    }

    [Theory]
    [InlineData("")] [InlineData("red")] [InlineData("#12")] [InlineData("rgb(300,0,0)")] [InlineData("rgba(1,2,3,2)")] [InlineData("hsl(1,2%,3%)")]
    public void Anything_else_is_not_a_color(string text) => Assert.Null(Rgba.Parse(text));

    [Fact]
    public void A_simple_layer_gives_its_point_line_and_polygon_colors()
    {
        var c = LayerColors.Read(J("{" + Style + ",\"renderer\":{\"kind\":\"simple\"}}"))!;
        Assert.Equal("simple", c.Kind);
        Assert.Equal(6, c.Point!.Radius);
        Assert.Equal(3, c.Line!.Width);
        Assert.Equal(0.4, c.Polygon!.Fill.A);
        Assert.Null(c.Unsupported);
    }

    [Fact]
    public void Categories_and_ranges_are_read_and_checked()
    {
        var u = LayerColors.Read(J("{" + Style + ",\"renderer\":{\"kind\":\"unique-values\",\"field\":\"TYPE\",\"categories\":[{\"value\":\"A\",\"color\":\"#111111\"},{\"value\":3,\"color\":\"#222222\"}]}}"))!;
        Assert.Equal(new[] { "A", "3" }, u.Categories.Select(x => x.Value));
        var b = LayerColors.Read(J("{" + Style + ",\"renderer\":{\"kind\":\"class-breaks\",\"field\":\"N\",\"stops\":[10,20],\"colors\":[\"#111111\",\"#222222\",\"#333333\"]}}"))!;
        Assert.Null(b.Unsupported);
        Assert.Equal(3, b.Colors.Count);
        var bad = LayerColors.Read(J("{" + Style + ",\"renderer\":{\"kind\":\"class-breaks\",\"field\":\"N\",\"stops\":[20,10],\"colors\":[\"#111111\",\"#222222\",\"#333333\"]}}"))!;
        Assert.NotNull(bad.Unsupported);
        var time = LayerColors.Read(J("{" + Style + ",\"renderer\":{\"kind\":\"time-bins\",\"field\":\"D\"}}"))!;
        Assert.Contains("time", time.Unsupported);
    }

    [Fact]
    public void A_layer_without_a_readable_style_keeps_pros_own()
    {
        Assert.Null(LayerColors.Read(J("{\"title\":\"x\"}")));
        Assert.Null(LayerColors.Read(J("{\"style\":{\"point\":{\"color\":\"nope\"}}}")));
    }

    private static readonly LayerField[] Fields = { new("TYPE", "Type", FilterFieldKind.Text), new("N", null, FilterFieldKind.Number) };

    [Fact]
    public void Colors_by_value_need_a_field_that_is_really_there_and_the_right_kind()
    {
        LayerColors Of(string renderer) => LayerColors.Read(J("{" + Style + "," + renderer + "}"))!;
        Assert.Equal("TYPE", ColorsToApply.For(Of("\"renderer\":{\"kind\":\"unique-values\",\"field\":\"Type\",\"categories\":[{\"value\":\"A\",\"color\":\"#111\"}]}"), Fields).FieldName);
        var missing = ColorsToApply.For(Of("\"renderer\":{\"kind\":\"unique-values\",\"field\":\"NOPE\",\"categories\":[{\"value\":\"A\",\"color\":\"#111\"}]}"), Fields);
        Assert.Equal("simple", missing.Kind);
        Assert.Single(missing.Problems);
        var text = ColorsToApply.For(Of("\"renderer\":{\"kind\":\"class-breaks\",\"field\":\"TYPE\",\"stops\":[1],\"colors\":[\"#111\",\"#222\"]}"), Fields);
        Assert.Equal("simple", text.Kind);
        Assert.Contains("not a number field", text.Problems[0]);
        Assert.Empty(ColorsToApply.For(Of("\"renderer\":{\"kind\":\"simple\"}"), Fields).Problems);
    }

    [Fact]
    public void Range_ends_sit_just_below_the_next_stop_and_read_like_the_portal_legend()
    {
        Assert.True(ColorsToApply.NextBelow(10) < 10 && ColorsToApply.NextBelow(10) > 9.999999999);
        Assert.True(ColorsToApply.NextBelow(-10) < -10);
        Assert.True(ColorsToApply.NextBelow(0) < 0);
        var s = new[] { 10.0, 20.5 };
        Assert.Equal(new[] { "< 10", "10 to < 20.5", ">= 20.5" }, Enumerable.Range(0, 3).Select(i => ColorsToApply.RangeLabel(s, i)));
    }
}
