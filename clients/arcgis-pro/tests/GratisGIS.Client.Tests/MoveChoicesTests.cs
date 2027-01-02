// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class MoveChoicesTests
{
    private static Finding F(string code, Severity s = Severity.Stop, string? subject = null) => new(code, s, "t", "d", null, subject);
    private static CheckResult R(params Finding[] f) => new() { Layer = "L", Findings = f, Complete = true };

    [Fact]
    public void Nothing_is_settled_until_the_person_chooses()
    {
        var c = new LayerChoices();
        foreach (var code in new[] { "definition-query", "z-or-m", "curves", "transformation-no-step", "name-case", "text-too-long", "date-zone" })
            Assert.False(c.Settles(F(code, subject: "A")), code);
    }

    [Fact]
    public void A_row_choice_settles_the_definition_query_and_not_choosing_does_not()
    {
        var c = new LayerChoices();
        Assert.Equal(LayerState.NeedsChoice, LayerStatus.Of(R(F("definition-query")), c));
        c.Rows = RowScope.All;
        Assert.Equal(LayerState.Ready, LayerStatus.Of(R(F("definition-query")), c));
    }

    [Fact]
    public void Only_the_rows_shown_settles_nothing_until_the_filtered_export_is_built()
    {
        Assert.False(LayerChoices.OnlyShownBuilt);
        var c = new LayerChoices { Rows = RowScope.OnlyShown };
        Assert.Equal(LayerState.NeedsChoice, LayerStatus.Of(R(F("definition-query")), c));
    }

    [Fact]
    public void A_choice_for_one_field_does_not_settle_another()
    {
        var c = new LayerChoices();
        c.NumbersAsText.Add("a");
        Assert.True(c.Settles(F("big-numbers", subject: "a")));
        Assert.False(c.Settles(F("big-numbers", subject: "A")));
        Assert.False(c.Settles(F("big-numbers", subject: "B")));
        Assert.False(c.Settles(F("big-numbers", subject: null)));
    }

    [Fact]
    public void A_choice_never_clears_a_stop_only_the_person_can_fix()
    {
        var c = new LayerChoices { DatumStep = "x", ZmKeptAsFields = true, Rows = RowScope.All };
        Assert.Equal(LayerState.NeedsYou, LayerStatus.Of(R(F("no-coordinate-system"), F("z-or-m")), c));
        Assert.Equal(LayerState.NeedsYou, LayerStatus.Of(R(F("made-up")), c));
    }

    [Fact]
    public void Anything_not_read_stays_unchecked_whatever_is_chosen()
    {
        var c = new LayerChoices { Rows = RowScope.All };
        Assert.Equal(LayerState.CouldNotCheck, LayerStatus.Of(R(F("topology-not-read", Severity.NotChecked)), c));
    }

    [Fact]
    public void A_datum_choice_settles_the_warning_and_the_stop()
    {
        var c = new LayerChoices { DatumStep = "NAD_1983_To_WGS_1984_5" };
        Assert.Equal(LayerState.Ready, LayerStatus.Of(R(F("reproject-no-step", Severity.Warning)), c));
        Assert.Equal(LayerState.Ready, LayerStatus.Of(R(F("transformation-no-step")), c));
        Assert.Equal(LayerState.NeedsChoice, LayerStatus.Of(R(F("transformation-no-step"))));
    }

    [Fact]
    public void Plain_notes_still_leave_a_layer_ready_with_notes_after_choices()
    {
        var c = new LayerChoices { CurvesAccepted = true };
        Assert.Equal(LayerState.ReadyWithNotes, LayerStatus.Of(R(F("curves", Severity.Warning), F("time-only", Severity.Warning)), c));
    }

    [Fact]
    public void The_report_lists_each_choice()
    {
        var c = new LayerChoices { Rows = RowScope.All, DatumStep = "S", DatumStepName = "NAD_X (1)" };
        c.Renames["Type"] = "Type_2";
        c.LeaveOutFields.Add("Blob");
        var lines = c.ReportLines();
        Assert.Contains("Rows: every row of the feature class.", lines);
        Assert.Contains("Datum step to WGS 84: NAD_X (1).", lines);
        Assert.Contains("Field Type is named Type_2 in the copy.", lines);
        Assert.Contains("Field Blob is left out of the copy.", lines);
        Assert.Empty(new LayerChoices().ReportLines());
    }

    [Fact]
    public void A_rename_proposal_is_free_and_never_a_reserved_name()
    {
        Assert.Equal("Type_2", RenameProposal.For("Type", new[] { "Type", "TYPE" }));
        Assert.Equal("Type_3", RenameProposal.For("Type", new[] { "Type", "type_2" }));
        Assert.DoesNotContain(RenameProposal.For("submitted_by", Array.Empty<string>()), MoveCheck.PortalFieldNames);
    }

    [Theory]
    [InlineData("", "Type a name.")]
    [InlineData("1abc", "Start with a letter (A to Z) or an underscore.")]
    [InlineData("été", "Start with a letter (A to Z) or an underscore.")]
    [InlineData("abé", "Use the letters A to Z, numbers and underscores only.")]
    [InlineData("a b", "Use the letters A to Z, numbers and underscores only.")]
    [InlineData("Submitted_By", "The portal keeps that name for itself.")]
    [InlineData("other", "Another field already has that name, whatever its capitals.")]
    [InlineData("name", "Type a different name.")]
    public void A_typed_rename_is_refused_with_the_reason(string typed, string why) =>
        Assert.Equal(why, RenameProposal.Problem(typed, new[] { "NAME", "Other" }, "name"));

    [Fact]
    public void Type_and_TYPE_are_different_fields_for_choices_but_the_name_clash_is_settled_by_either()
    {
        var c = new LayerChoices();
        c.Renames["TYPE"] = "TYPE_2";
        var clash = new Finding("name-case", Severity.Stop, "t", "d", null, "TYPE", "Type");
        Assert.True(c.Settles(clash));
        var c2 = new LayerChoices();
        c2.Renames["Type"] = "Type_2";
        Assert.True(c2.Settles(clash));
        Assert.False(new LayerChoices().Settles(clash));
        c2.LeaveOutFields.Add("TYPE");
        Assert.DoesNotContain("TYPE", c2.FinalNames(new[] { "Type", "TYPE" }));
        Assert.Equal(new[] { "Type_2" }, c2.FinalNames(new[] { "Type", "TYPE" }));
    }

    [Fact]
    public void A_good_typed_rename_has_no_problem() =>
        Assert.Null(RenameProposal.Problem("name_2", new[] { "NAME" }, "NAME"));
}
