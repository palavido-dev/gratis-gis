// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class SwitchExecutorTests
{
    private sealed class Log
    {
        public readonly List<string> Calls = new();
        public bool ReadBackOk = true;
        public bool ExportOk = true;
        public SwitchActions Actions() => new(
            _ => { Calls.Add("save"); return Task.CompletedTask; },
            _ => { Calls.Add("readback"); return Task.FromResult(ReadBackOk); },
            _ => { Calls.Add("repoint"); return Task.CompletedTask; },
            _ => { Calls.Add("record"); return Task.CompletedTask; },
            _ => { Calls.Add("export"); return Task.FromResult(ExportOk); });
    }

    private static SwitchPlan SwitchPlanOk() => SwitchPlans.ForSwitch(new("Parcels", MoveState.Verified, true, SourceRecheck.Unchanged, 0));
    private static SwitchPlan BackPlan(EditsSinceMove e) => SwitchPlans.ForSwitchBack("Parcels", MoveState.Switched, e, true, null, new DateTimeOffset(2026, 12, 20, 0, 0, 0, TimeSpan.Zero));

    [Fact]
    public async Task The_switch_saves_and_reads_back_the_old_connection_before_the_repoint()
    {
        var log = new Log();
        await SwitchExecutor.RunSwitchAsync(SwitchPlanOk(), log.Actions());
        Assert.Equal(new[] { "save", "readback", "repoint", "record" }, log.Calls);
    }

    [Fact]
    public async Task A_connection_that_cannot_be_read_back_stops_the_switch_before_anything_changes()
    {
        var log = new Log { ReadBackOk = false };
        await Assert.ThrowsAsync<SwitchRefusedException>(() => SwitchExecutor.RunSwitchAsync(SwitchPlanOk(), log.Actions()));
        Assert.Equal(new[] { "save", "readback" }, log.Calls);
    }

    [Fact]
    public async Task A_plan_that_is_not_allowed_runs_nothing()
    {
        var log = new Log();
        var blocked = SwitchPlans.ForSwitch(new("Parcels", MoveState.Copied, true, SourceRecheck.Unchanged, 0));
        await Assert.ThrowsAsync<SwitchRefusedException>(() => SwitchExecutor.RunSwitchAsync(blocked, log.Actions()));
        Assert.Empty(log.Calls);
    }

    [Fact]
    public async Task Switching_back_over_edits_needs_the_phrase_and_exports_first()
    {
        var edits = EditsSinceMove.FromHistory(false, 3, 0, 0, 0, 0);
        var log = new Log();
        await Assert.ThrowsAsync<SwitchRefusedException>(() => SwitchExecutor.RunSwitchBackAsync(BackPlan(edits), edits, "no", log.Actions()));
        Assert.Empty(log.Calls);
        await SwitchExecutor.RunSwitchBackAsync(BackPlan(edits), edits, " switch back ", log.Actions());
        Assert.Equal(new[] { "export", "repoint", "record" }, log.Calls);
    }

    [Fact]
    public async Task A_failed_export_stops_the_switch_back()
    {
        var edits = EditsSinceMove.FromHistory(false, 1, 0, 0, 0, 0);
        var log = new Log { ExportOk = false };
        await Assert.ThrowsAsync<SwitchRefusedException>(() => SwitchExecutor.RunSwitchBackAsync(BackPlan(edits), edits, "SWITCH BACK", log.Actions()));
        Assert.Equal(new[] { "export" }, log.Calls);
    }

    [Fact]
    public async Task The_executor_does_not_trust_a_plan_built_for_no_edits_when_the_counts_say_otherwise()
    {
        // A plan made with "no edits", run with counts that are capped (unknown): the executor still asks for the phrase and exports.
        var plan = BackPlan(EditsSinceMove.None);
        var capped = EditsSinceMove.FromHistory(true, 0, 0, 0, 0, 0);
        var log = new Log();
        await Assert.ThrowsAsync<SwitchRefusedException>(() => SwitchExecutor.RunSwitchBackAsync(plan, capped, null, log.Actions()));
        Assert.Empty(log.Calls);
        await SwitchExecutor.RunSwitchBackAsync(plan, capped, "SWITCH BACK", log.Actions());
        Assert.Equal(new[] { "export", "repoint", "record" }, log.Calls);
    }

    [Fact]
    public async Task Known_zero_edits_switch_back_without_the_phrase_or_an_export()
    {
        var log = new Log();
        await SwitchExecutor.RunSwitchBackAsync(BackPlan(EditsSinceMove.None), EditsSinceMove.None, null, log.Actions());
        Assert.Equal(new[] { "repoint", "record" }, log.Calls);
    }
}
