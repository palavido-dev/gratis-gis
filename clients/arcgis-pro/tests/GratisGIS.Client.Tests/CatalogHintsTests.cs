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
}
