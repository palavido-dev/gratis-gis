// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client;
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class CopyScreenTests
{
    private static readonly MoveGate On = new(() => true);
    private static readonly IReadOnlySet<string> None = new HashSet<string>();

    private static CheckResult Check(params Finding[] f) => new() { Layer = "Parcels", Findings = f, Complete = true };
    private static Finding Stop() => new("s", Severity.Stop, "Two fields share a name", "d", "Rename one.");
    private static Finding Open() => new("n", Severity.NotChecked, "Attachments were not looked for", "d");
    private static Finding Warn(string code = "w1") => new(code, Severity.Warning, "Shapes are stored in WGS 84", "d", "Accept.");

    // The check goes through a real CheckScreen, as the wiring will do. "accepted" are positions in the result's findings.
    private static CopyScreenInputs In(MoveState? state = null, CheckResult? check = null, int[]? accepted = null, bool running = false)
    {
        var screen = new CheckScreen();
        var r = check ?? Check();
        screen.Show(r);
        foreach (var p in accepted ?? Array.Empty<int>()) screen.SetAccepted(screen.Result!.KeyAt(p), true);
        return new("Parcels", state, screen.Snapshot(), running);
    }

    [Fact]
    public void With_the_gate_off_nothing_starts_and_the_reason_says_so()
    {
        var b = CopyScreen.Buttons(In(), new MoveGate());
        Assert.False(b.CanStart);
        Assert.Contains("turned off", b.WhyNotStart);
    }

    [Fact]
    public void A_clean_check_on_an_unmoved_layer_starts()
    {
        var b = CopyScreen.Buttons(In(), On);
        Assert.True(b.CanStart);
        Assert.Null(b.WhyNotStart);
    }

    [Fact]
    public void A_stop_a_thing_not_checked_or_an_unaccepted_warning_each_hold_the_copy_back_with_a_reason()
    {
        Assert.Contains("Rename one", CopyScreen.Buttons(In(check: Check(Stop())), On).WhyNotStart);
        Assert.Contains("not ready", CopyScreen.Buttons(In(check: Check(Open())), On).WhyNotStart);
        Assert.Contains("Accept the warning first", CopyScreen.Buttons(In(check: Check(Warn())), On).WhyNotStart);
        Assert.Contains("Accept the 2 warnings", CopyScreen.Buttons(In(check: Check(Warn("a"), Warn("b"))), On).WhyNotStart);
        Assert.True(CopyScreen.Buttons(In(check: Check(Warn()), accepted: new[] { 0 }), On).CanStart);
    }

    [Fact]
    public void Accepting_one_warning_does_not_accept_another_of_the_same_code()
    {
        var a = new Finding("pick-list-new", Severity.Warning, "A new pick list called Soil", "d", "f");
        var b = new Finding("pick-list-new", Severity.Warning, "A new pick list called Zoning", "d", "f");
        var c = Check(a, b);
        Assert.False(CopyScreen.Buttons(In(check: c, accepted: new[] { 0 }), On).CanStart);
        Assert.True(CopyScreen.Buttons(In(check: c, accepted: new[] { 0, 1 }), On).CanStart);
        Assert.False(CopyScreen.Buttons(In(check: c, accepted: new[] { 5 }), On).CanStart);
    }

    [Fact]
    public void An_unknown_severity_or_an_unfinished_check_holds_the_copy_back()
    {
        var odd = new Finding("future", (Severity)99, "A new kind of finding", "d", "Look at it.");
        Assert.False(CopyScreen.Buttons(In(check: Check(odd)), On).CanStart);
        var unfinished = new CheckResult { Layer = "Parcels" };
        var b = CopyScreen.Buttons(In(check: unfinished), On);
        Assert.False(b.CanStart);
        Assert.Contains("did not finish", b.WhyNotStart);
    }

    [Fact]
    public void An_acceptance_from_an_older_look_never_counts_for_a_newer_result()
    {
        var screen = new CheckScreen();
        screen.Show(Check(Warn("a")));
        Assert.True(screen.SetAccepted(screen.Result!.KeyAt(0), true));
        var older = screen.Snapshot()!;
        Assert.True(CopyScreen.Buttons(new("Parcels", null, older, false), On).CanStart);

        screen.Show(Check(Warn("a")));      // looked again: same warning, new result
        var newer = screen.Snapshot()!;
        var stale = new CheckSnapshot(newer.Result, older.Accepted);
        var b = CopyScreen.Buttons(new("Parcels", null, stale, false), On);
        Assert.False(b.CanStart);
        Assert.Contains("Accept the warning first", b.WhyNotStart);
        Assert.False(CopyScreen.Buttons(new("Parcels", null, newer, false), On).CanStart);
    }

    [Fact]
    public void Nothing_checked_means_nothing_to_start()
    {
        var b = CopyScreen.Buttons(new("Parcels", null, null, false), On);
        Assert.False(b.CanStart);
        Assert.Contains("not been checked", b.WhyNotStart);
    }

    [Fact]
    public void A_running_copy_can_be_stopped_and_cannot_be_started_twice()
    {
        var b = CopyScreen.Buttons(In(running: true), On);
        Assert.False(b.CanStart);
        Assert.True(b.CanStop);
    }

    [Theory]
    [InlineData(MoveState.Switched, false)]
    [InlineData(MoveState.Copying, true)]
    [InlineData(MoveState.Abandoned, true)]
    [InlineData(MoveState.SwitchedBack, true)]
    public void The_layers_state_decides_whether_a_copy_may_start(MoveState state, bool allowed)
    {
        var b = CopyScreen.Buttons(In(state), On);
        Assert.Equal(allowed, b.CanStart);
        if (!allowed) Assert.Contains("already switched", b.WhyNotStart);
    }

    [Theory]
    [InlineData(MoveState.Copied)]
    [InlineData(MoveState.Verified)]
    public void A_repeat_is_offered_only_when_the_portal_allows_it_and_says_why_not_otherwise(MoveState state)
    {
        var unknown = CopyScreen.Buttons(In(state), On);
        Assert.False(unknown.CanStart);
        Assert.Contains("cannot be repeated", unknown.WhyNotStart);

        var refused = CopyScreen.Buttons(In(state) with { RepeatAllowed = false, RepeatReason = "Someone edited the new layer." }, On);
        Assert.False(refused.CanStart);
        Assert.Equal("Someone edited the new layer.", refused.WhyNotStart);

        Assert.True(CopyScreen.Buttons(In(state) with { RepeatAllowed = true }, On).CanStart);
    }

    [Fact]
    public void A_stop_inside_the_photo_step_says_the_rows_are_in_and_a_stop_before_says_nothing_was_copied()
    {
        var inside = CopyScreen.Explain(new CopyInterruptedException("r", "x", new PhotosStoppedException(new[] { "Record 4: the file a.jpg cannot be read." })));
        Assert.Contains("a.jpg cannot be read", inside.Text);
        Assert.Contains("rows are in GratisGIS", inside.NextStep);
        Assert.DoesNotContain("Nothing was copied", inside.NextStep);

        var before = CopyScreen.Explain(new PhotosStoppedException(new[] { "Record 4: too big." }) { BeforeAnythingCopied = true });
        Assert.Contains("Nothing was copied", before.NextStep);

        var incomplete = CopyScreen.Explain(new CopyInterruptedException("r", "x", new PhotosIncompleteException(new[] { "b.jpg did not upload." })));
        Assert.Contains("b.jpg did not upload", incomplete.Text);
        Assert.Contains("layer stays in copying", incomplete.NextStep);
    }

    [Fact]
    public void After_a_count_mismatch_the_screen_says_the_export_must_be_fixed_first()
    {
        var m = CopyScreen.Explain(new CopyInterruptedException("r", "3 of 10 rows are missing.") { CountsDisagree = true });
        Assert.Contains("same counts", m.NextStep);
        Assert.DoesNotContain("continues where it stopped", m.NextStep);
    }

    [Fact]
    public void Every_way_a_run_can_stop_has_plain_words_and_says_what_happened_to_the_data()
    {
        var timeout = CopyScreen.Explain(new PortalException("x") { TimedOut = true });
        Assert.Contains("SDE data was not touched", timeout.Text);
        Assert.Equal(MessageKind.Warning, timeout.Kind);

        var interrupted = CopyScreen.Explain(new CopyInterruptedException("run1", "5 of 10 rows are missing from the copy."));
        Assert.Contains("continues where it stopped", interrupted.NextStep);

        var photos = CopyScreen.Explain(new PhotosStoppedException(new[] { "Record A: the file x.tif is over the limit." }) { BeforeAnythingCopied = true });
        Assert.Contains("Nothing was copied", photos.NextStep);

        Assert.Equal(MessageKind.Info, CopyScreen.Explain(new OperationCanceledException()).Kind);
        Assert.Contains("Sign in again", CopyScreen.Explain(new PortalException("no", 401)).NextStep);
        Assert.Contains("SDE data was not changed", CopyScreen.Explain(new InvalidOperationException("boom")).NextStep);
        Assert.Contains("turned off", CopyScreen.Explain(new MoveNotEnabledException()).Text);
        Assert.Contains("another window", CopyScreen.Explain(new CopyAlreadyRunningException()).Text);
    }
}
