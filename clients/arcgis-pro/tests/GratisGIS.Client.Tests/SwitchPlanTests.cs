// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class SwitchPlanTests
{
    private static SwitchInputs Ready(MoveState? state = MoveState.Verified) => new("Parcels", state, true, SourceRecheck.Unchanged, 0, DefinitionQueryRead: true);

    [Fact]
    public void A_verified_layer_with_everything_confirmed_may_switch_and_the_steps_come_in_order()
    {
        var plan = SwitchPlans.ForSwitch(Ready());
        Assert.True(plan.Allowed);
        Assert.Empty(plan.Blocks);
        Assert.Equal(new[] { SwitchStepKind.RecordOldConnection, SwitchStepKind.Repoint, SwitchStepKind.RecordSwitched, SwitchStepKind.ShowRetirementChecklist }, plan.Steps.Select(s => s.Kind));
        Assert.Contains("Your SDE data has not been changed", plan.Summary);
    }

    [Theory]
    [InlineData(null)]
    [InlineData(MoveState.Copying)]
    [InlineData(MoveState.Copied)]
    [InlineData(MoveState.Switched)]
    [InlineData(MoveState.SwitchedBack)]
    [InlineData(MoveState.Abandoned)]
    public void Only_a_verified_layer_switches(MoveState? state)
    {
        var plan = SwitchPlans.ForSwitch(Ready(state));
        Assert.False(plan.Allowed);
        Assert.Single(plan.Blocks);
        Assert.Empty(plan.Steps);
    }

    [Fact]
    public void A_layer_still_copying_is_called_incomplete()
        => Assert.Contains("incomplete", SwitchPlans.ForSwitch(Ready(MoveState.Copying)).Blocks[0]);

    [Fact]
    public void The_switch_waits_for_the_dba_confirmation_and_the_recheck()
    {
        Assert.Contains("read-only", Assert.Single(SwitchPlans.ForSwitch(Ready() with { DbaConfirmedReadOnly = false }).Blocks));
        Assert.Contains("checked again", Assert.Single(SwitchPlans.ForSwitch(Ready() with { Recheck = SourceRecheck.NotRun }).Blocks));
        var all = SwitchPlans.ForSwitch(new("Parcels", MoveState.Copied, false, SourceRecheck.NotRun, 0, DefinitionQueryRead: true));
        Assert.Equal(3, all.Blocks.Count);
        // Saving the old connection is the plan's first step, so it is never a reason to refuse.
        Assert.DoesNotContain(SwitchPlans.ForSwitch(Ready()).Blocks, b => b.Contains("old connection"));
    }

    [Fact]
    public void A_source_that_changed_late_blocks_and_offers_to_copy_again()
    {
        var plan = SwitchPlans.ForSwitch(Ready() with { Recheck = SourceRecheck.Changed });
        Assert.False(plan.Allowed);
        Assert.True(plan.OfferCopyAgain);
        Assert.Contains("Copy it again", plan.Blocks[0]);
    }

    [Fact]
    public void Other_maps_with_the_same_layer_are_a_warning_not_a_block()
    {
        var one = SwitchPlans.ForSwitch(Ready() with { OtherMapsWithTheSameLayer = 1 });
        Assert.True(one.Allowed);
        Assert.Contains("One other map", Assert.Single(one.Warnings));
        Assert.Contains("3 other maps", Assert.Single(SwitchPlans.ForSwitch(Ready() with { OtherMapsWithTheSameLayer = 3 }).Warnings));
    }

    // ===== switching back =====

    private static readonly DateTimeOffset Moved = new(2026, 12, 28, 10, 0, 0, TimeSpan.Zero);

    [Fact]
    public void Switching_back_with_no_edits_since_the_move_loses_nothing_and_asks_for_nothing_typed()
    {
        var plan = SwitchPlans.ForSwitchBack("Parcels", MoveState.Switched, EditsSinceMove.None, true, null, Moved);
        Assert.True(plan.Allowed);
        Assert.Null(plan.TypedConfirmationPhrase);
        Assert.False(plan.ExportChangesFirst);
        Assert.Contains("loses nothing", plan.Summary);
        Assert.DoesNotContain(plan.Steps, s => s.Kind == SwitchStepKind.ExportChanges);
        Assert.True(plan.TypedConfirmationOk(null));
    }

    [Fact]
    public void Edits_since_the_move_need_the_typed_words_and_an_export_first_and_the_counts_are_in_the_text()
    {
        var plan = SwitchPlans.ForSwitchBack("Parcels", MoveState.Switched, new(true, 214, 12, 3, 0, 0), true, null, Moved);
        Assert.True(plan.Allowed);
        Assert.Equal("SWITCH BACK", plan.TypedConfirmationPhrase);
        Assert.True(plan.ExportChangesFirst);
        Assert.Contains("214 edits", plan.Summary);
        Assert.Contains("added 12", plan.Summary);
        Assert.Contains("deleted 3 features", plan.Summary);
        Assert.Contains("Dec 28", plan.Summary);
        Assert.Contains("will not appear in SDE", plan.Summary);
        Assert.Equal(new[] { SwitchStepKind.ExportChanges, SwitchStepKind.TypedConfirmation, SwitchStepKind.Repoint, SwitchStepKind.RecordSwitched }, plan.Steps.Select(s => s.Kind));
        Assert.False(plan.TypedConfirmationOk("yes"));
        Assert.False(plan.TypedConfirmationOk(null));
        Assert.True(plan.TypedConfirmationOk("  switch back "));
    }

    [Theory]
    [InlineData(0, 0, 0, 1, 0)]
    [InlineData(0, 0, 0, 0, 2)]
    public void Attachment_and_related_record_edits_count_as_edits(long edited, long added, long deleted, long att, long child)
    {
        var plan = SwitchPlans.ForSwitchBack("Parcels", MoveState.Switched, new(true, edited, added, deleted, att, child), true, null, Moved);
        Assert.NotNull(plan.TypedConfirmationPhrase);
        Assert.True(plan.ExportChangesFirst);
    }

    [Fact]
    public void Counts_that_are_not_known_are_never_taken_as_no_edits()
    {
        var plan = SwitchPlans.ForSwitchBack("Parcels", MoveState.Switched, EditsSinceMove.Unknown, true, null, Moved);
        Assert.NotNull(plan.TypedConfirmationPhrase);
        Assert.True(plan.ExportChangesFirst);
        Assert.Contains("could not count", plan.Summary);
    }

    [Fact]
    public void Switching_back_is_refused_once_the_sde_layer_is_retired_and_from_any_state_but_switched()
    {
        var retired = SwitchPlans.ForSwitchBack("Parcels", MoveState.Switched, EditsSinceMove.None, false, "Jan 30", Moved);
        Assert.False(retired.Allowed);
        Assert.Contains("retired on Jan 30", retired.Blocks[0]);
        var gone = SwitchPlans.ForSwitchBack("Parcels", MoveState.Switched, EditsSinceMove.None, false, null, Moved);
        Assert.Contains("cannot be opened", gone.Blocks[0]);
        Assert.False(SwitchPlans.ForSwitchBack("Parcels", MoveState.Verified, EditsSinceMove.None, true, null, Moved).Allowed);
        Assert.False(SwitchPlans.ForSwitchBack("Parcels", null, EditsSinceMove.None, true, null, Moved).Allowed);
    }

    [Fact]
    public void Every_switch_back_plan_says_a_frozen_sde_stays_read_only()
    {
        Assert.Contains(SwitchPlans.ForSwitchBack("Parcels", MoveState.Switched, EditsSinceMove.None, true, null, Moved).Warnings, w => w.Contains("stays read-only"));
    }

    [Fact]
    public void The_retirement_checklist_leaves_every_step_to_the_dba_and_mentions_versions_only_when_there_are_some()
    {
        var plain = SwitchPlans.RetirementChecklist("Parcels", false);
        Assert.Contains("has not been changed by the add-in", plain[0]);
        Assert.Contains("read-only", plain[1]);
        Assert.DoesNotContain(plain, x => x.Contains("Versions in SDE"));
        Assert.Contains(SwitchPlans.RetirementChecklist("Parcels", true), x => x.Contains("Versions in SDE are not copied"));
        foreach (var line in SwitchPlans.RetirementChecklist("Parcels", true)) { Assert.DoesNotContain("—", line); Assert.DoesNotContain("--", line); }
    }

    [Fact]
    public void The_plan_types_hold_no_repoint_or_database_call()
    {
        // The plan is data and text. It has no way to repoint a layer or touch a database.
        var asm = typeof(SwitchPlans).Assembly;
        Assert.DoesNotContain(asm.GetReferencedAssemblies(), a => a.Name!.Contains("ArcGIS", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public void Counts_from_a_capped_or_incomplete_history_are_unknown_never_zero()
    {
        Assert.False(EditsSinceMove.FromHistory(true, 0, 0, 0, 0, 0).Known);
        Assert.False(EditsSinceMove.FromHistory(false, null, 0, 0, 0, 0).Known);
        Assert.False(EditsSinceMove.FromHistory(false, 0, 0, 0, 0, -1).Known);
        Assert.True(EditsSinceMove.FromHistory(false, 0, 0, 0, 0, 0).IsNone);
        Assert.False(EditsSinceMove.FromHistory(true, 0, 0, 0, 0, 0).IsNone);
        var some = EditsSinceMove.FromHistory(false, 2, 1, 0, 0, 0);
        Assert.True(some.Known);
        Assert.False(some.IsNone);
    }
}
