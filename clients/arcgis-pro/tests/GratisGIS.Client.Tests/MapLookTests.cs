// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;
using GratisGIS.Client;
using Xunit;

namespace GratisGIS.Client.Tests;

public class MapLookTests
{
    private static readonly LayerField[] Fields =
    {
        new("STATUS", "Status", false), new("SIZE_MM", "Size", true), new("NOTES", null, false),
    };

    private static FilterOutcome T(string comb, params (string F, string Op, string V)[] c) =>
        FilterToSql.Translate(new LayerFilter(comb, c.Select(x => new FilterClause(x.F, x.Op, x.V)).ToList()), Fields);

    [Fact]
    public void Tests_on_text_and_numbers_become_a_where_clause()
    {
        Assert.Equal("STATUS = 'Open'", T("all", ("STATUS", "==", "Open")).Where);
        Assert.Equal("(STATUS <> 'O''Neil' OR STATUS IS NULL)", T("all", ("STATUS", "!=", "O'Neil")).Where);
        Assert.Equal("SIZE_MM >= 150", T("all", ("SIZE_MM", ">=", "150")).Where);
        Assert.Equal("(STATUS = 'Open') AND (SIZE_MM < 20.5)", T("all", ("STATUS", "==", "Open"), ("SIZE_MM", "<", "20.5")).Where);
        Assert.Equal("(STATUS IS NULL) OR (NOTES IS NOT NULL)", T("any", ("STATUS", "is-null", ""), ("NOTES", "is-not-null", "")).Where);
    }

    [Fact]
    public void Contains_ignores_case_and_escapes_wildcards()
    {
        Assert.Equal("UPPER(NOTES) LIKE UPPER('%50\\%\\_a%') ESCAPE '\\'", T("all", ("NOTES", "contains", "50%_a")).Where);
        Assert.Equal("(NOTES IS NULL OR UPPER(NOTES) NOT LIKE UPPER('%x%') ESCAPE '\\')", T("all", ("NOTES", "not-contains", "x")).Where);
    }

    [Fact]
    public void A_field_can_be_found_by_its_alias_but_only_when_exactly_one_matches()
    {
        Assert.Equal("STATUS = 'a'", T("all", ("Status", "==", "a")).Where);
        var twice = new[] { new LayerField("A", "Same", false), new LayerField("B", "Same", false) };
        Assert.NotNull(FilterToSql.Translate(new LayerFilter("all", new[] { new FilterClause("Same", "==", "x") }), twice).Problem);
    }

    [Theory]
    [InlineData("MISSING", "==", "x", "could not be found")]
    [InlineData("SIZE_MM", "==", "big", "number field")]
    [InlineData("STATUS", ">", "5", "text field")]
    [InlineData("SIZE_MM", ">", "abc", "not a number")]
    [InlineData("STATUS", "equals-loose", "x", "cannot be copied")]
    [InlineData("STATUS", "in", "a,b", "cannot be copied")]
    public void A_test_that_cannot_be_said_exactly_applies_nothing_and_says_why(string field, string op, string value, string why)
    {
        var o = T("all", ("STATUS", "==", "Open"), (field, op, value));
        Assert.Null(o.Where);
        Assert.Contains(why, o.Problem);
    }

    [Fact]
    public void An_unknown_way_of_joining_tests_is_not_guessed()
    {
        Assert.NotNull(T("either", ("STATUS", "==", "a")).Problem);
    }

    [Fact]
    public void Zoom_limits_become_pro_scales_with_zero_meaning_none()
    {
        var (min, max) = ScaleLimits.ForZoom(10, 16, 40);
        Assert.True(min > max && max > 0);
        Assert.Equal(MapOpen.ScaleForZoom(10, 40), min);
        Assert.Equal((0d, 0d), ScaleLimits.ForZoom(null, null, 40));
        Assert.Equal((0d, 0d), ScaleLimits.ForZoom(0, 22, 40));
    }

    [Fact]
    public void A_layer_entry_gives_its_filter_and_zoom_limits_and_a_plain_one_gives_none()
    {
        var e = JsonDocument.Parse("{\"filter\":{\"combinator\":\"any\",\"clauses\":[{\"field\":\"STATUS\",\"op\":\"==\",\"value\":\"Open\"}]},\"scale\":{\"minZoom\":8,\"maxZoom\":null}}").RootElement;
        var look = LayerLook.Read(e)!;
        Assert.Equal("any", look.Filter!.Combinator);
        Assert.Equal(8, look.MinZoom);
        Assert.Null(look.MaxZoom);
        Assert.Null(LayerLook.Read(JsonDocument.Parse("{\"filter\":null,\"scale\":{\"minZoom\":null,\"maxZoom\":null}}").RootElement));
    }

    [Fact]
    public void Problems_are_collected_and_the_rest_still_applies()
    {
        var look = new LayerLook(new LayerFilter("all", new[] { new FilterClause("NOPE", "==", "x") }), 10, null);
        var r = LookToApply.For(look, Fields, 40);
        Assert.Null(r.Where);
        Assert.True(r.MinScale > 0);
        Assert.Single(r.Problems);
        Assert.StartsWith("filter not copied", r.Problems[0]);
        Assert.Contains("zoom limits not copied", LookToApply.For(look, Fields, null).Problems.Last());
    }

    [Fact]
    public void A_map_with_a_filter_that_did_not_copy_opens_in_a_window_and_says_which()
    {
        var plan = new MapOpenPlan("Water", new[] { new OpenLayer("A", "i", "k", true, 1, null) }, Array.Empty<SkippedLayer>(), null, null,
            new[] { new SkippedLayer("A", "filter not copied: the field \"X\" could not be found on the layer in Pro") });
        Assert.True(plan.NeedsWindow);
        Assert.Contains("A: filter not copied", plan.Report());
    }
}

public class MapLookNotCopiedTests
{
    [Fact]
    public void A_time_window_a_boundary_clip_and_a_relate_filter_are_named_not_dropped()
    {
        var e = System.Text.Json.JsonDocument.Parse("{\"timeFilter\":{\"field\":\"D\"},\"boundaryFilterItemId\":\"b1\",\"source\":{\"kind\":\"data-layer\",\"itemId\":\"i\",\"via\":{\"x\":1}}}").RootElement;
        var look = LayerLook.Read(e)!;
        var r = LookToApply.For(look, Array.Empty<LayerField>(), 40);
        Assert.Equal(3, r.Problems.Count);
        Assert.Contains(r.Problems, p => p.StartsWith("time window not copied"));
        Assert.Contains(r.Problems, p => p.StartsWith("boundary clip not copied"));
        Assert.Contains(r.Problems, p => p.StartsWith("relate filter not copied"));
    }

    [Fact]
    public void A_null_time_filter_is_nothing()
    {
        Assert.Null(LayerLook.Read(System.Text.Json.JsonDocument.Parse("{\"timeFilter\":null}").RootElement));
    }
}
