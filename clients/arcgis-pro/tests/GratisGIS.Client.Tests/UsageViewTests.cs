// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client;
using Xunit;

namespace GratisGIS.Client.Tests;

public class UsageViewTests
{
    private static UsageReport Report(IReadOnlyList<UsedBy> items, CollectionUse? c = null) =>
        new(items, c ?? new CollectionUse(true, 0, Array.Empty<string>(), null));

    [Fact]
    public void The_summary_counts_each_kind()
    {
        var r = Report(new[] { new UsedBy("1", "map", "A"), new UsedBy("2", "map", "B"), new UsedBy("3", "data_collection", "C") }, new CollectionUse(true, 1, new[] { "C" }, null));
        Assert.Equal("Used by 2 maps and 1 data collection", r.Summary(true));
    }

    [Fact]
    public void The_collection_count_from_the_portal_wins_when_it_is_larger()
    {
        var r = Report(new[] { new UsedBy("3", "data_collection", "C") }, new CollectionUse(true, 12, new[] { "C" }, null));
        Assert.Equal("Used by 12 data collections", r.Summary(true));
    }

    [Fact]
    public void Nothing_reads_as_nothing_only_when_it_was_checked()
    {
        Assert.Equal("Nothing uses this yet", Report(Array.Empty<UsedBy>()).Summary(true));
        Assert.Equal("Nothing uses this yet", Report(Array.Empty<UsedBy>()).Summary(false));
        var unknown = Report(Array.Empty<UsedBy>(), new CollectionUse(false, 0, Array.Empty<string>(), "You need edit access"));
        Assert.DoesNotContain("yet", unknown.Summary(true));
        Assert.Contains("could not be checked (You need edit access)", unknown.Warning(true));
    }

    [Fact]
    public void A_warning_is_only_for_maps_that_collections_follow()
    {
        var follow = Report(Array.Empty<UsedBy>(), new CollectionUse(true, 2, new[] { "a", "b" }, null));
        Assert.Equal("2 data collections follow this map. Changes to its layers reach crews in the field.", follow.Warning(true));
        Assert.Null(follow.Warning(false));
        Assert.Null(Report(Array.Empty<UsedBy>()).Warning(true));
    }

    [Fact]
    public void Groups_put_maps_first_and_sort_by_title()
    {
        var r = Report(new[] { new UsedBy("1", "dashboard", "Z"), new UsedBy("2", "map", "b"), new UsedBy("3", "map", "A") });
        var g = r.Groups();
        Assert.Equal(new[] { "Maps", "Dashboards" }, g.Select(x => x.Heading));
        Assert.Equal(new[] { "A", "b" }, g[0].Items.Select(i => i.Title));
    }

    [Theory]
    [InlineData("public", "Public")]
    [InlineData("org", "Your organization")]
    [InlineData("private", "Private")]
    [InlineData(null, "")]
    public void Access_words_are_plain(string? a, string expected) => Assert.Equal(expected, UsageReport.AccessLabel(a));
}
