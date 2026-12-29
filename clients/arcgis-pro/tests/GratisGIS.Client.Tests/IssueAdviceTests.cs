// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class IssueAdviceTests
{
    private static Finding F(string code, Severity s) => new(code, s, "t", "d");
    private static CheckResult R(params Finding[] f) => new() { Layer = "L", Findings = f, Complete = true };

    [Fact]
    public void An_unknown_code_is_for_the_person_with_no_button()
    {
        var a = IssueAdvice.For(F("made-up", Severity.Stop));
        Assert.Equal(FixKind.You, a.Kind);
        Assert.Null(a.ActionLabel);
    }

    [Fact]
    public void A_stop_is_never_shown_as_information()
    {
        Assert.Equal(FixKind.You, IssueAdvice.For(F("count", Severity.Stop)).Kind);
        Assert.Equal(FixKind.You, IssueAdvice.For(F("time-only", Severity.Stop)).Kind);
    }

    [Fact]
    public void Anything_not_read_is_not_checked_whatever_its_code()
    {
        Assert.Equal(FixKind.NotChecked, IssueAdvice.For(F("curves-not-read", Severity.NotChecked)).Kind);
        Assert.Equal(FixKind.NotChecked, IssueAdvice.For(F("z-or-m", Severity.NotChecked)).Kind);
    }

    [Theory]
    [InlineData("z-or-m")]
    [InlineData("z-or-m-points")]
    [InlineData("text-too-long")]
    [InlineData("curves")]
    [InlineData("field-binary")]
    [InlineData("not-a-number")]
    [InlineData("attachment-oversize")]
    public void A_fix_that_loses_data_is_a_yes(string code) =>
        Assert.Equal(FixKind.Yes, IssueAdvice.For(F(code, Severity.Stop)).Kind);

    [Fact]
    public void The_map_filter_is_a_choice_and_never_chosen_for_the_person()
    {
        var a = IssueAdvice.For(F("definition-query", Severity.Stop));
        Assert.Equal(FixKind.Choice, a.Kind);
        Assert.DoesNotContain("all rows by default", a.WhatItDoes ?? "");
    }

    [Fact]
    public void Every_button_says_the_source_is_not_changed_or_that_the_person_runs_it()
    {
        foreach (var code in new[] { "definition-query", "z-or-m", "name-case", "date-zone", "transformation-no-step", "disk-space", "no-coordinate-system", "read-failed" })
        {
            var a = IssueAdvice.For(F(code, Severity.Stop));
            Assert.NotNull(a.WhatItDoes);
            Assert.True(a.WhatItDoes!.Contains("not changed") || a.WhatItDoes.Contains("You run it") || a.WhatItDoes.Contains("changes nothing") || a.WhatItDoes.Contains("for this move"), code);
        }
    }

    [Fact]
    public void A_layer_with_a_choice_stop_needs_a_choice_and_one_with_a_source_stop_needs_the_person()
    {
        Assert.Equal(LayerState.NeedsChoice, LayerStatus.Of(R(F("z-or-m", Severity.Stop))));
        Assert.Equal(LayerState.NeedsYou, LayerStatus.Of(R(F("z-or-m", Severity.Stop), F("no-coordinate-system", Severity.Stop))));
        Assert.Equal(LayerState.NeedsYou, LayerStatus.Of(R(F("made-up", Severity.Stop))));
    }

    [Fact]
    public void Anything_unread_is_never_ready()
    {
        Assert.Equal(LayerState.CouldNotCheck, LayerStatus.Of(R(F("topology-not-read", Severity.NotChecked))));
        Assert.Equal(LayerState.CouldNotCheck, LayerStatus.Of(new CheckResult { Layer = "L" }));
    }

    [Fact]
    public void A_yes_or_a_choice_never_reads_as_ready_whatever_its_severity()
    {
        foreach (var code in new[] { "curves", "z-or-m", "text-too-long", "definition-query", "date-zone" })
            foreach (var sev in new[] { Severity.Info, Severity.Warning, Severity.Stop })
                Assert.Equal(LayerState.NeedsChoice, LayerStatus.Of(R(F(code, sev))));
    }

    [Fact]
    public void Z_and_M_on_points_keep_as_fields_but_on_other_shapes_say_so()
    {
        var points = MoveCheck.Evaluate(new LayerFacts { Name = "p", HasZ = true, IsPoints = true });
        var lines = MoveCheck.Evaluate(new LayerFacts { Name = "l", HasZ = true, IsPoints = false });
        var unknown = MoveCheck.Evaluate(new LayerFacts { Name = "u", HasM = true });
        Assert.Contains(points.Findings, f => f.Code == "z-or-m-points");
        Assert.Contains(lines.Findings, f => f.Code == "z-or-m");
        Assert.Contains(unknown.Findings, f => f.Code == "z-or-m");
        Assert.Contains("lines and polygons", IssueAdvice.For(new Finding("z-or-m", Severity.Stop, "t", "d")).WhatItDoes!);
        Assert.DoesNotContain("number fields", IssueAdvice.For(new Finding("z-or-m", Severity.Stop, "t", "d")).WhatItDoes!);
    }

    [Fact]
    public void A_datum_choice_warning_needs_a_choice_but_a_plain_note_is_ready_with_notes()
    {
        Assert.Equal(LayerState.NeedsChoice, LayerStatus.Of(R(F("reproject-no-step", Severity.Warning))));
        Assert.Equal(LayerState.ReadyWithNotes, LayerStatus.Of(R(F("time-only", Severity.Warning))));
        Assert.Equal(LayerState.Ready, LayerStatus.Of(R(F("count", Severity.Info))));
    }

    [Fact]
    public void Accept_notes_ticks_only_notes_that_need_no_fix_each_by_its_key()
    {
        var r = R(F("time-only", Severity.Warning), F("reproject-no-step", Severity.Warning), F("fixed-width", Severity.Warning));
        var notes = LayerStatus.AcceptableNotes(r);
        Assert.Equal(2, notes.Count);
        Assert.DoesNotContain(notes, n => n.Finding.Code == "reproject-no-step");
    }

    [Fact]
    public void The_map_headline_counts_layers()
    {
        Assert.Equal("All 2 layers are ready to move", LayerStatus.MapHeadline(new[] { LayerState.Ready, LayerState.ReadyWithNotes }));
        Assert.Equal("1 layer ready, 2 need attention", LayerStatus.MapHeadline(new[] { LayerState.Ready, LayerState.NeedsYou, LayerState.CouldNotCheck }));
        Assert.Equal("2 layers ready, 1 needs attention", LayerStatus.MapHeadline(new[] { LayerState.Ready, LayerState.Ready, LayerState.NeedsChoice }));
    }

    [Fact]
    public void Every_code_the_check_can_report_is_in_the_table()
    {
        var src = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "../../../../../src/GratisGIS.Client/Move/MoveCheck.cs"));
        var codes = System.Text.RegularExpressions.Regex.Matches(src, @"(?:Stop|Warn|Info)\(""([a-z0-9-]+)""").Select(m => m.Groups[1].Value).Distinct();
        var missing = codes.Where(c => !IssueAdvice.Knows(c)).ToList();
        Assert.True(missing.Count == 0, "Not in the advice table: " + string.Join(", ", missing));
    }
}
