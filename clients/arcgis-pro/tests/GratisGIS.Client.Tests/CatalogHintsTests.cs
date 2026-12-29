// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client;
using Xunit;

namespace GratisGIS.Client.Tests;

public class CatalogHintsTests
{
    [Fact]
    public void The_hint_says_why_the_button_is_off_and_says_nothing_when_it_is_on()
    {
        Assert.Equal("Select a layer to add it", CatalogHints.Add(true, false, false, false));
        Assert.Equal("Only data layers can be added to a map", CatalogHints.Add(true, false, true, false));
        Assert.Equal("", CatalogHints.Add(true, false, true, true));
        Assert.Equal("", CatalogHints.Add(true, true, false, false));   // busy: the screen already says so
        Assert.Equal("", CatalogHints.Add(false, false, false, false)); // signed out: the sign-in page is showing
    }

    [Fact]
    public void A_row_is_named_by_its_title_and_type()
    {
        Assert.Equal("Kitchener Water Valves, Data layer", CatalogHints.RowName("Kitchener Water Valves", "Data layer"));
        Assert.Equal("Untitled, Map", CatalogHints.RowName("  ", "Map"));
        Assert.Equal("Parks", CatalogHints.RowName("Parks", null));
    }

    [Theory]
    [InlineData("The remote server returned an error: (401) Unauthorized.")]
    [InlineData("HTTP 401")]
    [InlineData("Invalid token.")]
    public void A_refused_sign_in_becomes_one_plain_sentence_that_says_what_to_do(string raw)
    {
        var text = CatalogHints.ExplainAddFailure(raw, "matt-operator");
        Assert.NotNull(text);
        Assert.Contains("matt-operator", text);
        Assert.Contains("personal API key", text);
        Assert.DoesNotContain("401", text);
        Assert.Contains("still needs it", text);   // an organization-shared layer is not anonymous either
    }

    [Fact]
    public void Other_failures_are_left_alone()
    {
        Assert.Null(CatalogHints.ExplainAddFailure("The map is not open", "x"));
        Assert.Null(CatalogHints.ExplainAddFailure("", "x"));
        Assert.Null(CatalogHints.ExplainAddFailure(null, "x"));
    }
}
