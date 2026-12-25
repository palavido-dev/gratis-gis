// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class SwitchExecutorTests
{
    private sealed class Log
    {
        public Log() { SwitchExecutor.AskWait = TimeSpan.Zero; SwitchExecutor.AskAttempts = 3; }
        public Queue<object> Asks = new();
        public readonly List<MoveState> AskTargets = new();
        public bool LayerStillOnNew = true;
        public int AskCalls;
        public readonly List<string> Calls = new();
        public bool ReadBackOk = true;
        public bool PortalAllows = true;
        public ExportResult? Export = new("C:\\out\\changes.gdb", 3, 0, 0);
        public Exception? RepointFails;
        public Exception? RecordFails;
        public Exception? UndoFails;
        public CancellationTokenSource? CancelDuringRepoint;
        public CancellationToken? RepointToken;
        public SwitchActions Actions() => new(
            _ => { Calls.Add("save"); return Task.CompletedTask; },
            _ => { Calls.Add("readback"); return Task.FromResult(ReadBackOk); },
            _ => { Calls.Add("portal"); return Task.FromResult(PortalAllows); },
            t =>
            {
                Calls.Add("repoint");
                RepointToken = t;
                CancelDuringRepoint?.Cancel();
                return RepointFails is null ? Task.CompletedTask : Task.FromException(RepointFails);
            },
            _ => { Calls.Add("undo"); return UndoFails is null ? Task.CompletedTask : Task.FromException(UndoFails); },
            _ => { Calls.Add("record"); return RecordFails is null ? Task.CompletedTask : Task.FromException(RecordFails); },
            (target, _) =>
            {
                Calls.Add("ask");
                AskCalls++;
                AskTargets.Add(target);
                var next = Asks.Count > 0 ? Asks.Dequeue() : PortalSwitchState.NotAtTarget;
                return next is Exception e ? Task.FromException<PortalSwitchState>(e) : Task.FromResult((PortalSwitchState)next);
            },
            _ => { Calls.Add("where"); return Task.FromResult(LayerStillOnNew); },
            _ => { Calls.Add("export"); return Task.FromResult(Export); });
    }

    private static SwitchPlan SwitchPlanOk() => SwitchPlans.ForSwitch(new("Parcels", MoveState.Verified, true, SourceRecheck.Unchanged, 0, DefinitionQueryRead: true));
    private static SwitchPlan BackPlan(EditsSinceMove e) => SwitchPlans.ForSwitchBack("Parcels", MoveState.Switched, e, true, null, new DateTimeOffset(2026, 12, 20, 0, 0, 0, TimeSpan.Zero));
    private static EditsSinceMove Three() => EditsSinceMove.FromHistory(false, 3, 0, 0, 0, 0);

    [Fact]
    public void A_plan_says_whether_it_is_a_switch_or_a_switch_back()
    {
        Assert.Equal(SwitchDirection.Switch, SwitchPlanOk().Direction);
        Assert.Equal(SwitchDirection.SwitchBack, BackPlan(EditsSinceMove.None).Direction);
    }

    [Fact]
    public async Task A_plan_of_the_other_direction_runs_nothing()
    {
        var log = new Log();
        await Assert.ThrowsAsync<SwitchRefusedException>(() => SwitchExecutor.RunSwitchAsync(BackPlan(EditsSinceMove.None), log.Actions()));
        await Assert.ThrowsAsync<SwitchRefusedException>(() => SwitchExecutor.RunSwitchBackAsync(SwitchPlanOk(), EditsSinceMove.None, null, log.Actions()));
        Assert.Empty(log.Calls);
    }

    [Fact]
    public async Task The_switch_saves_reads_back_and_asks_the_portal_before_the_repoint()
    {
        var log = new Log();
        await SwitchExecutor.RunSwitchAsync(SwitchPlanOk(), log.Actions());
        Assert.Equal(new[] { "save", "readback", "portal", "repoint", "record" }, log.Calls);
    }

    [Fact]
    public async Task A_connection_that_cannot_be_read_back_stops_the_switch_before_anything_changes()
    {
        var log = new Log { ReadBackOk = false };
        await Assert.ThrowsAsync<SwitchRefusedException>(() => SwitchExecutor.RunSwitchAsync(SwitchPlanOk(), log.Actions()));
        Assert.Equal(new[] { "save", "readback" }, log.Calls);
    }

    [Fact]
    public async Task A_portal_that_no_longer_says_verified_stops_the_switch_before_the_repoint()
    {
        var log = new Log { PortalAllows = false };
        var ex = await Assert.ThrowsAsync<SwitchRefusedException>(() => SwitchExecutor.RunSwitchAsync(SwitchPlanOk(), log.Actions()));
        Assert.Contains("no longer says", ex.Message);
        Assert.DoesNotContain("repoint", log.Calls);
    }

    [Fact]
    public async Task A_plan_that_is_not_allowed_runs_nothing()
    {
        var log = new Log();
        var blocked = SwitchPlans.ForSwitch(new("Parcels", MoveState.Copied, true, SourceRecheck.Unchanged, 0, DefinitionQueryRead: true));
        await Assert.ThrowsAsync<SwitchRefusedException>(() => SwitchExecutor.RunSwitchAsync(blocked, log.Actions()));
        Assert.Empty(log.Calls);
    }

    [Fact]
    public async Task A_cancel_before_the_repoint_stops_it_and_a_cancel_during_it_does_not()
    {
        var before = new CancellationTokenSource();
        before.Cancel();
        var log = new Log();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => SwitchExecutor.RunSwitchAsync(SwitchPlanOk(), log.Actions(), before.Token));
        Assert.DoesNotContain("repoint", log.Calls);

        var during = new CancellationTokenSource();
        var log2 = new Log { CancelDuringRepoint = during };
        await SwitchExecutor.RunSwitchAsync(SwitchPlanOk(), log2.Actions(), during.Token);
        Assert.Equal(new[] { "save", "readback", "portal", "repoint", "record" }, log2.Calls);
        Assert.False(log2.RepointToken!.Value.CanBeCanceled);
    }

    [Fact]
    public async Task A_failed_record_points_the_layer_back_and_says_so()
    {
        var log = new Log { RecordFails = new IOException("portal unreachable") };
        var ex = await Assert.ThrowsAsync<SwitchFailedException>(() => SwitchExecutor.RunSwitchAsync(SwitchPlanOk(), log.Actions()));
        Assert.Equal(WhereThingsStand.RestoredToOriginal, ex.Stands);
        Assert.Contains("pointed back", ex.Message);
        Assert.Equal(new[] { "save", "readback", "portal", "repoint", "record", "ask", "undo" }, log.Calls);
    }

    [Fact]
    public async Task A_failed_repoint_is_undone_too_because_it_may_have_half_finished()
    {
        var log = new Log { RepointFails = new InvalidOperationException("source busy") };
        var ex = await Assert.ThrowsAsync<SwitchFailedException>(() => SwitchExecutor.RunSwitchAsync(SwitchPlanOk(), log.Actions()));
        Assert.Equal(WhereThingsStand.RestoredToOriginal, ex.Stands);
        Assert.Contains("undo", log.Calls);
        Assert.DoesNotContain("record", log.Calls);
        Assert.DoesNotContain("ask", log.Calls);
    }

    [Fact]
    public async Task When_the_undo_fails_too_the_message_says_the_layer_is_left_on_the_new_source()
    {
        var log = new Log { RecordFails = new IOException("portal unreachable"), UndoFails = new IOException("project locked") };
        var ex = await Assert.ThrowsAsync<SwitchFailedException>(() => SwitchExecutor.RunSwitchAsync(SwitchPlanOk(), log.Actions()));
        Assert.Equal(WhereThingsStand.LeftOnNewSource, ex.Stands);
        Assert.Contains("points at GratisGIS", ex.Message);
        Assert.Contains("failed too", ex.Message);
        Assert.Contains("project locked", ex.Message);
    }

    [Fact]
    public async Task Switching_back_over_edits_needs_the_phrase_and_a_matching_export_first()
    {
        var edits = Three();
        var log = new Log();
        await Assert.ThrowsAsync<SwitchRefusedException>(() => SwitchExecutor.RunSwitchBackAsync(BackPlan(edits), edits, "no", log.Actions()));
        Assert.Empty(log.Calls);
        await SwitchExecutor.RunSwitchBackAsync(BackPlan(edits), edits, " switch back ", log.Actions());
        Assert.Equal(new[] { "export", "portal", "repoint", "record" }, log.Calls);
    }

    [Fact]
    public async Task A_missing_or_mismatched_export_stops_the_switch_back()
    {
        var edits = Three();
        foreach (var bad in new ExportResult?[] { null, new ExportResult("", 3, 0, 0), new ExportResult("C:\\o.gdb", 2, 0, 0), new ExportResult("C:\\o.gdb", 3, 1, 0) })
        {
            var log = new Log { Export = bad };
            await Assert.ThrowsAsync<SwitchRefusedException>(() => SwitchExecutor.RunSwitchBackAsync(BackPlan(edits), edits, "SWITCH BACK", log.Actions()));
            Assert.Equal(new[] { "export" }, log.Calls);
        }
    }

    [Fact]
    public async Task If_either_the_plan_or_the_counts_say_edits_or_unknown_both_the_phrase_and_the_export_are_required()
    {
        // Plan built for edits, run with counts that say none: the plan's ask still holds.
        var planWithEdits = BackPlan(Three());
        var log = new Log();
        await Assert.ThrowsAsync<SwitchRefusedException>(() => SwitchExecutor.RunSwitchBackAsync(planWithEdits, EditsSinceMove.None, null, log.Actions()));
        Assert.Empty(log.Calls);
        await SwitchExecutor.RunSwitchBackAsync(planWithEdits, EditsSinceMove.None, "SWITCH BACK", log.Actions());
        Assert.Equal(new[] { "export", "portal", "repoint", "record" }, log.Calls);

        // Plan built for no edits, run with capped (unknown) counts: the counts' ask holds.
        var plan = BackPlan(EditsSinceMove.None);
        var capped = EditsSinceMove.FromHistory(true, 0, 0, 0, 0, 0);
        var log2 = new Log();
        await Assert.ThrowsAsync<SwitchRefusedException>(() => SwitchExecutor.RunSwitchBackAsync(plan, capped, null, log2.Actions()));
        Assert.Empty(log2.Calls);
        await SwitchExecutor.RunSwitchBackAsync(plan, capped, "SWITCH BACK", log2.Actions());
        Assert.Equal(new[] { "export", "portal", "repoint", "record" }, log2.Calls);
    }

    [Fact]
    public async Task Known_zero_edits_in_both_places_switch_back_without_the_phrase_or_an_export()
    {
        var log = new Log();
        await SwitchExecutor.RunSwitchBackAsync(BackPlan(EditsSinceMove.None), EditsSinceMove.None, null, log.Actions());
        Assert.Equal(new[] { "portal", "repoint", "record" }, log.Calls);
    }

    [Fact]
    public async Task A_failed_record_on_switch_back_points_the_layer_back_at_the_gratisgis_copy()
    {
        var log = new Log { RecordFails = new IOException("portal unreachable") };
        var ex = await Assert.ThrowsAsync<SwitchFailedException>(() => SwitchExecutor.RunSwitchBackAsync(BackPlan(EditsSinceMove.None), EditsSinceMove.None, null, log.Actions()));
        Assert.Equal(WhereThingsStand.RestoredToOriginal, ex.Stands);
        Assert.Contains("GratisGIS copy", ex.Message);
    }

    [Fact]
    public async Task An_export_is_written_under_a_temporary_name_and_renamed_when_complete()
    {
        var dir = Directory.CreateTempSubdirectory().FullName;
        try
        {
            var final = Path.Combine(dir, "changes.json");
            string? seen = null;
            await ExportFile.WriteAtomicallyAsync(final, async tmp =>
            {
                seen = tmp;
                await File.WriteAllTextAsync(tmp, "{}");
                Assert.False(File.Exists(final));
            });
            Assert.NotEqual(final, seen);
            Assert.True(File.Exists(final));
            Assert.False(File.Exists(seen!));
            // Never over an existing file.
            await Assert.ThrowsAsync<IOException>(() => ExportFile.WriteAtomicallyAsync(final, _ => Task.CompletedTask));
        }
        finally { Directory.Delete(dir, true); }
    }

    [Fact]
    public async Task A_failed_export_leaves_nothing_under_the_final_name_and_removes_the_temporary_file()
    {
        var dir = Directory.CreateTempSubdirectory().FullName;
        try
        {
            var final = Path.Combine(dir, "changes.json");
            await Assert.ThrowsAsync<InvalidOperationException>(() => ExportFile.WriteAtomicallyAsync(final, async tmp =>
            {
                await File.WriteAllTextAsync(tmp, "half");
                throw new InvalidOperationException("disk full");
            }));
            Assert.Empty(Directory.GetFileSystemEntries(dir));
        }
        finally { Directory.Delete(dir, true); }
    }

    // ---- a lost reply: the portal may have recorded the move although the answer never came back ----

    private static readonly Exception Timeout = new PortalException("did not answer in time.") { TimedOut = true };

    [Fact]
    public async Task A_switch_whose_reply_was_lost_but_the_portal_has_it_is_a_success_and_nothing_is_undone()
    {
        var log = new Log { RecordFails = Timeout };
        log.Asks.Enqueue(PortalSwitchState.AtTarget);
        await SwitchExecutor.RunSwitchAsync(SwitchPlanOk(), log.Actions());
        Assert.DoesNotContain("undo", log.Calls);
    }

    [Fact]
    public async Task A_switch_back_whose_reply_was_lost_but_the_portal_has_it_is_a_success_and_nothing_is_undone()
    {
        var log = new Log { RecordFails = Timeout };
        log.Asks.Enqueue(PortalSwitchState.AtTarget);
        await SwitchExecutor.RunSwitchBackAsync(BackPlan(EditsSinceMove.None), EditsSinceMove.None, null, log.Actions());
        Assert.DoesNotContain("undo", log.Calls);
    }

    [Fact]
    public async Task The_portal_is_asked_again_when_it_does_not_answer_and_a_later_answer_counts()
    {
        var log = new Log { RecordFails = Timeout };
        log.Asks.Enqueue(Timeout);
        log.Asks.Enqueue(PortalSwitchState.Unknown);
        log.Asks.Enqueue(PortalSwitchState.AtTarget);
        await SwitchExecutor.RunSwitchAsync(SwitchPlanOk(), log.Actions());
        Assert.Equal(3, log.AskCalls);
        Assert.DoesNotContain("undo", log.Calls);
    }

    [Fact]
    public async Task A_portal_that_stays_unreachable_leaves_the_layer_alone_and_says_portal_unknown_in_both_directions()
    {
        foreach (var back in new[] { false, true })
        {
            var log = new Log { RecordFails = Timeout };
            for (var i = 0; i < 3; i++) log.Asks.Enqueue(Timeout);
            var run = back
                ? SwitchExecutor.RunSwitchBackAsync(BackPlan(EditsSinceMove.None), EditsSinceMove.None, null, log.Actions())
                : SwitchExecutor.RunSwitchAsync(SwitchPlanOk(), log.Actions());
            var ex = await Assert.ThrowsAsync<SwitchFailedException>(() => run);
            Assert.Equal(WhereThingsStand.PortalUnknown, ex.Stands);
            Assert.Contains("did not say whether", ex.Message);
            Assert.Contains("Retry", ex.Message);
            Assert.DoesNotContain("undo", log.Calls);
        }
    }

    [Fact]
    public async Task A_confirmed_not_recorded_points_the_layer_back_in_both_directions()
    {
        foreach (var back in new[] { false, true })
        {
            var log = new Log { RecordFails = Timeout };
            log.Asks.Enqueue(PortalSwitchState.NotAtTarget);
            var run = back
                ? SwitchExecutor.RunSwitchBackAsync(BackPlan(EditsSinceMove.None), EditsSinceMove.None, null, log.Actions())
                : SwitchExecutor.RunSwitchAsync(SwitchPlanOk(), log.Actions());
            var ex = await Assert.ThrowsAsync<SwitchFailedException>(() => run);
            Assert.Equal(WhereThingsStand.RestoredToOriginal, ex.Stands);
            Assert.Contains("undo", log.Calls);
        }
    }

    [Fact]
    public async Task Retry_starts_by_asking_the_portal_and_does_not_record_twice_when_it_already_has_the_move()
    {
        var log = new Log();
        log.Asks.Enqueue(PortalSwitchState.AtTarget);
        await SwitchExecutor.RetryAfterPortalUnknownAsync(SwitchPlanOk(), log.Actions());
        Assert.Equal(new[] { "where", "ask" }, log.Calls);
    }

    [Fact]
    public async Task Retry_records_again_when_the_portal_says_it_is_not_there_and_stays_unknown_when_it_cannot_answer()
    {
        var log = new Log();
        log.Asks.Enqueue(PortalSwitchState.NotAtTarget);
        await SwitchExecutor.RetryAfterPortalUnknownAsync(SwitchPlanOk(), log.Actions());
        Assert.Equal(new[] { "where", "ask", "record" }, log.Calls);

        var log2 = new Log();
        for (var i = 0; i < 3; i++) log2.Asks.Enqueue(Timeout);
        var ex = await Assert.ThrowsAsync<SwitchFailedException>(() => SwitchExecutor.RetryAfterPortalUnknownAsync(BackPlan(EditsSinceMove.None), log2.Actions()));
        Assert.Equal(WhereThingsStand.PortalUnknown, ex.Stands);
        Assert.DoesNotContain("undo", log2.Calls);
    }

    [Fact]
    public async Task The_portal_is_asked_for_the_right_target_in_each_direction()
    {
        var sw = new Log { RecordFails = Timeout };
        sw.Asks.Enqueue(PortalSwitchState.AtTarget);
        await SwitchExecutor.RunSwitchAsync(SwitchPlanOk(), sw.Actions());
        Assert.Equal(new[] { MoveState.Switched }, sw.AskTargets);

        var back = new Log { RecordFails = Timeout };
        back.Asks.Enqueue(PortalSwitchState.AtTarget);
        await SwitchExecutor.RunSwitchBackAsync(BackPlan(EditsSinceMove.None), EditsSinceMove.None, null, back.Actions());
        Assert.Equal(new[] { MoveState.SwitchedBack }, back.AskTargets);
        Assert.DoesNotContain("undo", back.Calls);
    }

    [Fact]
    public async Task A_switch_back_whose_reply_was_lost_and_whose_portal_still_says_switched_is_pointed_back_at_gratisgis()
    {
        var log = new Log { RecordFails = Timeout };
        log.Asks.Enqueue(PortalSwitchState.NotAtTarget);
        var ex = await Assert.ThrowsAsync<SwitchFailedException>(() => SwitchExecutor.RunSwitchBackAsync(BackPlan(EditsSinceMove.None), EditsSinceMove.None, null, log.Actions()));
        Assert.Equal(WhereThingsStand.RestoredToOriginal, ex.Stands);
        Assert.Equal(new[] { MoveState.SwitchedBack }, log.AskTargets);
    }

    [Fact]
    public async Task Any_error_from_the_ask_hook_counts_as_no_answer_and_the_layer_is_left_alone()
    {
        var log = new Log { RecordFails = Timeout };
        for (var i = 0; i < 3; i++) log.Asks.Enqueue(new InvalidOperationException("hook bug"));
        var ex = await Assert.ThrowsAsync<SwitchFailedException>(() => SwitchExecutor.RunSwitchAsync(SwitchPlanOk(), log.Actions()));
        Assert.Equal(WhereThingsStand.PortalUnknown, ex.Stands);
        Assert.DoesNotContain("undo", log.Calls);
    }

    [Fact]
    public async Task A_retry_is_refused_when_the_layer_no_longer_points_at_the_new_source_and_the_words_follow_what_the_portal_says()
    {
        var notThere = new Log { LayerStillOnNew = false };
        notThere.Asks.Enqueue(PortalSwitchState.NotAtTarget);
        var ex = await Assert.ThrowsAsync<SwitchRefusedException>(() => SwitchExecutor.RetryAfterPortalUnknownAsync(SwitchPlanOk(), notThere.Actions()));
        Assert.Contains("nothing was recorded", ex.Message);
        Assert.DoesNotContain("record", notThere.Calls);

        // A lost reply: the portal may already hold the move, so "nothing was recorded" must not be said.
        var held = new Log { LayerStillOnNew = false };
        held.Asks.Enqueue(PortalSwitchState.AtTarget);
        var ex2 = await Assert.ThrowsAsync<SwitchRefusedException>(() => SwitchExecutor.RetryAfterPortalUnknownAsync(SwitchPlanOk(), held.Actions()));
        Assert.DoesNotContain("nothing was recorded", ex2.Message);
        Assert.Contains("switch it back", ex2.Message);
        Assert.Contains("agree", ex2.Message);
        Assert.DoesNotContain("record", held.Calls);
        Assert.DoesNotContain("undo", held.Calls);

        // The portal cannot be reached: neither claim is made.
        var unknown = new Log { LayerStillOnNew = false };
        for (var i = 0; i < 3; i++) unknown.Asks.Enqueue(Timeout);
        var ex3 = await Assert.ThrowsAsync<SwitchRefusedException>(() => SwitchExecutor.RetryAfterPortalUnknownAsync(BackPlan(EditsSinceMove.None), unknown.Actions()));
        Assert.DoesNotContain("nothing was recorded", ex3.Message);
        Assert.Contains("did not say whether", ex3.Message);
        Assert.Equal(new[] { MoveState.SwitchedBack, MoveState.SwitchedBack, MoveState.SwitchedBack }, unknown.AskTargets);
    }

    private static SwitchPlan QueryPlan()
    {
        var ids = QueryProof.Digest(new[] { "a", "b" });
        var fields = new Dictionary<string, CopyQueryField> { ["STATUS"] = new("STATUS", QueryFieldKind.WholeNumber) };
        return SwitchPlans.ForSwitch(new("Parcels", MoveState.Verified, true, SourceRecheck.Unchanged, 0, true, "STATUS = 2", fields, new QueryProof("\"STATUS\" = 2", 2, 5, ids, 2, 5, ids, "STATUS = 2", ids, ids)));
    }

    [Fact]
    public async Task The_definition_query_is_set_after_the_repoint_and_before_the_record()
    {
        var plan = QueryPlan();
        var h = new Log();
        string? applied = null;
        await SwitchExecutor.RunSwitchAsync(plan, h.Actions() with { ApplyDefinitionQuery = (w, _) => { applied = w; h.Calls.Add("query"); return Task.CompletedTask; } });
        Assert.Equal("\"STATUS\" = 2", applied);
        Assert.True(h.Calls.IndexOf("repoint") < h.Calls.IndexOf("query") && h.Calls.IndexOf("query") < h.Calls.IndexOf("record"));
    }

    [Theory]
    [InlineData(PortalSwitchState.AtTarget)]
    [InlineData(PortalSwitchState.Unknown)]
    [InlineData(PortalSwitchState.NotAtTarget)]
    public async Task A_query_that_cannot_be_set_points_the_layer_back_at_once_whatever_the_portal_would_say(PortalSwitchState portalWouldSay)
    {
        var h = new Log();
        h.Asks.Enqueue(portalWouldSay);
        var ex = await Assert.ThrowsAsync<SwitchFailedException>(() => SwitchExecutor.RunSwitchAsync(QueryPlan(),
            h.Actions() with { ApplyDefinitionQuery = (_, _) => Task.FromException(new InvalidOperationException("no")) }));
        Assert.Equal(WhereThingsStand.RestoredToOriginal, ex.Stands);
        Assert.Contains("undo", h.Calls);
        Assert.DoesNotContain("record", h.Calls);
        Assert.DoesNotContain("ask", h.Calls);   // the portal is not asked: nothing was recorded by this run
    }

    [Fact]
    public async Task A_plan_with_a_query_to_carry_is_refused_before_anything_changes_when_the_add_in_cannot_set_it()
    {
        var h = new Log();
        await Assert.ThrowsAsync<SwitchRefusedException>(() => SwitchExecutor.RunSwitchAsync(QueryPlan(), h.Actions()));
        Assert.Empty(h.Calls);
    }
}
