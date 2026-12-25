// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class CheckScreenTests
{
    private static CheckResult R(params Finding[] f) => new() { Layer = "Parcels", Findings = f };
    private static Finding W(string c) => new(c, Severity.Warning, "w " + c, "d", "f");
    private static Finding S() => new("stop", Severity.Stop, "stop", "d", "f");
    private static Finding N() => new("open", Severity.NotChecked, "open", "d");
    private static Finding I() => new("info", Severity.Info, "info", "d");

    [Fact]
    public void Nothing_shown_yet_is_not_ready()
    {
        var s = new CheckScreen();
        Assert.False(s.ReadyToCopy);
        Assert.Equal("Not checked yet.", s.Headline);
        Assert.Empty(s.Groups());
        Assert.False(s.SetAccepted("w1", true));
        Assert.False(s.AcceptAll());
    }

    [Fact]
    public void Warnings_are_accepted_one_by_one_and_taken_back()
    {
        var s = new CheckScreen();
        s.Show(R(W("a"), W("b")));
        Assert.False(s.ReadyToCopy);
        Assert.True(s.SetAccepted("a", true));
        Assert.Equal(1, s.WarningsLeft);
        Assert.True(s.SetAccepted("b", true));
        Assert.True(s.ReadyToCopy);
        Assert.True(s.SetAccepted("a", false));
        Assert.False(s.ReadyToCopy);
    }

    [Fact]
    public void A_stop_a_thing_not_checked_or_an_unknown_code_can_never_be_accepted()
    {
        var s = new CheckScreen();
        s.Show(R(S(), N(), I(), W("a")));
        Assert.False(s.SetAccepted("stop", true));
        Assert.False(s.SetAccepted("open", true));
        Assert.False(s.SetAccepted("info", true));
        Assert.False(s.SetAccepted("nope", true));
        Assert.False(s.AcceptAll());
        s.SetAccepted("a", true);
        Assert.False(s.ReadyToCopy);
    }

    [Fact]
    public void Accept_all_works_only_when_nothing_stops_the_move()
    {
        var s = new CheckScreen();
        s.Show(R(W("a"), W("b")));
        Assert.True(s.AcceptAll());
        Assert.True(s.ReadyToCopy);
    }

    [Fact]
    public void Looking_again_clears_every_acceptance()
    {
        var s = new CheckScreen();
        s.Show(R(W("a")));
        s.SetAccepted("a", true);
        Assert.True(s.ReadyToCopy);
        s.Show(R(W("a")));
        Assert.Empty(s.Accepted);
        Assert.False(s.ReadyToCopy);
    }

    [Fact]
    public void Groups_come_in_reading_order_and_empty_ones_are_left_out()
    {
        var s = new CheckScreen();
        s.Show(R(I(), W("a"), N(), S()));
        Assert.Equal(new[] { Severity.Stop, Severity.NotChecked, Severity.Warning, Severity.Info }, s.Groups().Select(g => g.Severity));
        s.Show(R(I()));
        Assert.Single(s.Groups());
        Assert.True(s.ReadyToCopy);
    }
}
