// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class CheckScreenTests
{
    private static CheckResult R(params Finding[] f) => new() { Layer = "Parcels", Findings = f, Complete = true };
    private static Finding W(string c, string? name = null) => new(c, Severity.Warning, "w " + c + (name is null ? "" : " " + name), "d", "f");
    // A finding's key is its position in the result's list.
    private static string K(CheckScreen s, int position) => s.Result!.KeyAt(position);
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
        Assert.True(s.SetAccepted(K(s, 0), true));
        Assert.Equal(1, s.WarningsLeft);
        Assert.True(s.SetAccepted(K(s, 1), true));
        Assert.True(s.ReadyToCopy);
        Assert.True(s.SetAccepted(K(s, 0), false));
        Assert.False(s.ReadyToCopy);
    }

    [Fact]
    public void A_stop_a_thing_not_checked_or_an_unknown_code_can_never_be_accepted()
    {
        var s = new CheckScreen();
        s.Show(R(S(), N(), I(), W("a")));
        Assert.False(s.SetAccepted(K(s, 0), true));
        Assert.False(s.SetAccepted(K(s, 1), true));
        Assert.False(s.SetAccepted(K(s, 2), true));
        Assert.False(s.SetAccepted("nope", true));
        Assert.False(s.AcceptAll());
        s.SetAccepted(K(s, 3), true);
        Assert.False(s.ReadyToCopy);
    }

    [Fact]
    public void Two_warnings_of_one_code_are_accepted_separately()
    {
        var s = new CheckScreen();
        s.Show(R(W("pick-list-new", "Soil"), W("pick-list-new", "Zoning")));
        Assert.True(s.SetAccepted(K(s, 0), true));
        Assert.Equal(1, s.WarningsLeft);
        Assert.False(s.ReadyToCopy);
        Assert.True(s.SetAccepted(K(s, 1), true));
        Assert.True(s.ReadyToCopy);
        Assert.True(s.SetAccepted(K(s, 0), false));
        Assert.Equal(1, s.WarningsLeft);
        Assert.False(s.SetAccepted("f0", true));
    }

    [Fact]
    public void Two_findings_that_read_exactly_alike_are_still_accepted_one_at_a_time()
    {
        var alike = new ExistingCopy("i1", "Parcels", "Dana", new DateTime(2026, 12, 28), MoveState.Verified);
        var other = new ExistingCopy("i2", "Parcels", "Dana", new DateTime(2026, 12, 28), MoveState.Verified);
        var r = MoveCheck.Evaluate(MoveCheckTests.CleanFacts() with { ExistingCopies = new[] { alike, other } });
        var same = r.Warnings.Where(w => w.Code == "already-moved").ToList();
        Assert.Equal(2, same.Count);
        Assert.Equal(same[0], same[1]);
        var s = new CheckScreen();
        s.Show(r);
        var keys = s.Result!.KeyedWarnings.Where(k => k.Finding.Code == "already-moved").Select(k => k.Key).ToList();
        Assert.Equal(2, keys.Distinct().Count());
        Assert.True(s.SetAccepted(keys[0], true));
        Assert.Contains(keys[1], s.Result!.KeyedWarnings.Select(k => k.Key));
        Assert.DoesNotContain(keys[1], s.Accepted);
        Assert.False(s.ReadyToCopy);
        Assert.Equal(1 + s.Result.KeyedWarnings.Count(k => k.Finding.Code != "already-moved" && !s.Accepted.Contains(k.Key)), s.WarningsLeft);
    }

    [Fact]
    public void An_unknown_severity_is_a_stop_not_clear()
    {
        var odd = new Finding("future", (Severity)99, "A new kind of finding", "d");
        var s = new CheckScreen();
        s.Show(R(odd));
        Assert.False(s.ReadyToCopy);
        Assert.False(s.Result!.Ready);
        Assert.Equal(Severity.Stop, s.Groups().Single().Severity);
        Assert.Contains(odd, s.Groups().Single().Items);
        Assert.Contains("must be dealt with first", s.Headline);
        Assert.False(s.SetAccepted("f0", true));
    }

    [Fact]
    public void A_result_that_was_not_finished_is_never_ready()
    {
        var s = new CheckScreen();
        s.Show(new CheckResult { Layer = "Parcels" });
        Assert.False(s.ReadyToCopy);
        Assert.Contains("did not finish", s.Headline);
        Assert.False(s.AcceptAll());
    }

    [Fact]
    public void Changing_the_callers_list_later_changes_nothing()
    {
        var list = new List<Finding> { I() };
        var s = new CheckScreen();
        s.Show(new CheckResult { Layer = "Parcels", Findings = list, Complete = true });
        Assert.True(s.ReadyToCopy);
        list.Add(S());
        Assert.True(s.ReadyToCopy);
        Assert.Single(s.Result!.Findings);
    }

    [Fact]
    public void A_key_from_one_look_never_matches_a_newer_look_of_the_same_findings()
    {
        var s = new CheckScreen();
        s.Show(R(W("a")));
        var oldKey = K(s, 0);
        s.Show(R(W("a")));
        Assert.NotEqual(oldKey, K(s, 0));
        Assert.False(s.SetAccepted(oldKey, true));
        Assert.Equal(1, s.WarningsLeft);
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
        s.SetAccepted(K(s, 0), true);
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
