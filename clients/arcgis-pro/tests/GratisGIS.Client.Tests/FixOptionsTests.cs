// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class FixOptionsTests
{
    private static Finding F(string code, Severity s = Severity.Stop, string? subject = null, string? also = null) => new(code, s, "t", "d", null, subject, also);

    [Fact]
    public void A_finding_with_no_button_gets_none()
    {
        Assert.Empty(FixOptions.For(F("no-coordinate-system")));
        Assert.Empty(FixOptions.For(F("made-up")));
        Assert.Empty(FixOptions.For(F("time-only", Severity.Warning)));
        Assert.Empty(FixOptions.For(F("topology-not-read", Severity.NotChecked)));
    }

    [Fact]
    public void Only_all_rows_is_offered_for_a_definition_query()
    {
        var o = FixOptions.For(F("definition-query"));
        Assert.Single(o);
        Assert.Equal("rows-all", o[0].Id);
        Assert.False(o[0].NeedsYes);
    }

    [Theory]
    [InlineData("z-or-m")]
    [InlineData("z-or-m-points")]
    [InlineData("curves")]
    [InlineData("field-binary")]
    [InlineData("not-a-number")]
    [InlineData("text-too-long")]
    [InlineData("attachment-oversize")]
    public void A_choice_that_loses_data_needs_a_yes(string code) =>
        Assert.All(FixOptions.For(F(code)), o => Assert.True(o.NeedsYes));

    [Fact]
    public void Every_button_says_the_source_is_not_changed()
    {
        foreach (var code in new[] { "definition-query", "z-or-m", "curves", "field-binary", "text-too-long", "big-numbers", "name-case", "pick-list-differs" })
            Assert.All(FixOptions.For(F(code)), o => Assert.Contains("not changed", o.WhatItDoes));
    }

    [Fact]
    public void Applying_a_choice_settles_the_finding_and_undo_opens_it_again()
    {
        var c = new LayerChoices();
        var f = F("big-numbers", subject: "Pop");
        Assert.Null(FixOptions.Apply(f, FixOptions.For(f)[0], c));
        Assert.True(c.Settles(f));
        FixOptions.Undo(f, c);
        Assert.False(c.Settles(f));
    }

    [Fact]
    public void A_choice_for_a_field_with_no_name_is_refused_with_a_reason()
    {
        var c = new LayerChoices();
        var f = F("field-binary");
        Assert.NotNull(FixOptions.Apply(f, FixOptions.For(f)[0], c));
        Assert.False(c.Settles(f));
    }

    [Fact]
    public void A_rename_takes_a_free_name_and_two_renames_never_collide()
    {
        var c = new LayerChoices { KnownFields = new[] { "Type", "TYPE", "Type_2" } };
        var a = F("name-case", subject: "TYPE", also: "Type");
        Assert.Null(FixOptions.Apply(a, FixOptions.For(a)[0], c));
        Assert.Equal("TYPE_3", c.Renames["TYPE"]); // Type_2 is taken, whatever the capitals
        var b = F("name-case", subject: "Type", also: "TYPE");
        Assert.Null(FixOptions.Apply(b, FixOptions.For(b)[0], c));
        Assert.NotEqual(c.Renames["TYPE"], c.Renames["Type"], StringComparer.OrdinalIgnoreCase);
    }

    [Fact]
    public void Rename_without_the_field_names_is_refused()
    {
        var f = F("name-case", subject: "TYPE", also: "Type");
        Assert.NotNull(FixOptions.Apply(f, FixOptions.For(f)[0], new LayerChoices()));
    }

    [Fact]
    public void Three_fields_that_differ_only_by_capitals_need_two_renames()
    {
        var c = new LayerChoices { KnownFields = new[] { "Type", "TYPE", "type" } };
        var f1 = F("name-case", subject: "TYPE", also: "Type");
        var f2 = F("name-case", subject: "type", also: "Type");
        c.Renames["Type"] = "Type_2";
        Assert.False(c.Settles(f1)); // TYPE and type still clash
        Assert.False(c.Settles(f2));
        c.Renames["TYPE"] = "TYPE_2";
        Assert.False(c.Settles(f1)); // TYPE_2 now clashes with Type_2
        c.Renames["TYPE"] = "TYPE_3";
        Assert.True(c.Settles(f1));
        Assert.True(c.Settles(f2));
    }
}

public class FixOptionsReviewTests
{
    private static Finding F(string code, string? subject = null, string? also = null) => new(code, Severity.Stop, "t", "d", null, subject, also);

    [Fact]
    public void A_yes_to_keeping_z_is_not_a_yes_to_dropping_it()
    {
        var c = new LayerChoices();
        var keep = F("z-or-m-points");
        var drop = F("z-or-m");
        FixOptions.Apply(keep, FixOptions.For(keep)[0], c);
        Assert.True(c.Settles(keep));
        Assert.False(c.Settles(drop));
        FixOptions.Apply(drop, FixOptions.For(drop)[0], c);
        Assert.True(c.Settles(drop));
        FixOptions.Undo(keep, c);
        Assert.False(c.Settles(keep));
        Assert.True(c.Settles(drop));
    }

    [Fact]
    public void A_rename_records_the_name_shown_and_refuses_one_that_is_taken_now()
    {
        var c = new LayerChoices { KnownFields = new[] { "Type", "TYPE" } };
        var f = F("name-case", "TYPE", "Type");
        var shown = FixOptions.RenameName(f, c)!;
        Assert.Equal("TYPE_2", shown);
        c.Renames["Type"] = "TYPE_2"; // another rename takes the name after the button was drawn
        Assert.NotNull(FixOptions.Apply(f, FixOptions.For(f)[0], c, shown));
        Assert.False(c.Renames.ContainsKey("TYPE"));
        Assert.Null(FixOptions.Apply(f, FixOptions.For(f)[0], c, FixOptions.RenameName(f, c)));
        Assert.Equal("TYPE_3", c.Renames["TYPE"]);
    }

    [Fact]
    public void Texts_say_what_carry_as_text_and_the_shared_list_do()
    {
        Assert.Contains("no longer a number", FixOptions.For(F("big-numbers", "A"))[0].WhatItDoes);
        Assert.Contains("shares", FixOptions.For(F("pick-list-differs", "A"))[0].WhatItDoes);
    }
}

public class DatumOptionsTests
{
    private static Finding F(string code) => new(code, Severity.Stop, "t", "d", null);

    [Fact]
    public void One_button_per_step_and_none_chosen_until_clicked()
    {
        var c = new LayerChoices();
        var f = F("transformation");
        var o = FixOptions.ForDatum(f, new[] { new DatumStepFacts("a", "NAD_X (1)"), new DatumStepFacts("b", null) });
        Assert.Equal(2, o.Count);
        Assert.Equal("Use NAD_X (1)", o[0].Label);
        Assert.Equal("Use step 2", o[1].Label);
        Assert.All(o, x => Assert.True(x.NeedsYes));
        Assert.False(c.Settles(f));
        Assert.Null(FixOptions.Apply(f, o[1], c));
        Assert.Equal("b", c.DatumStep);
        Assert.True(c.Settles(f));
        FixOptions.Undo(f, c);
        Assert.Null(c.DatumStep);
        Assert.False(c.Settles(f));
    }

    [Fact]
    public void No_steps_or_another_code_gives_no_buttons()
    {
        Assert.Empty(FixOptions.ForDatum(F("transformation"), Array.Empty<DatumStepFacts>()));
        Assert.Empty(FixOptions.ForDatum(F("curves"), new[] { new DatumStepFacts("a", null) }));
    }

    [Fact]
    public void Facts_steps_reach_the_result() =>
        Assert.Equal("x", MoveCheck.Evaluate(new LayerFacts { Name = "L", TransformationOptions = new[] { new DatumStepFacts("x", null) } }).DatumOptions[0].Identity);
}

public class AcceptNotesTests
{
    private static CheckResult R(params Finding[] f) => new() { Layer = "L", Findings = f, Complete = true };

    [Fact]
    public void Only_notes_that_need_no_fix_are_accepted_and_they_are_listed_in_the_report()
    {
        var note = new Finding("reproject-same-datum", Severity.Warning, "Shapes are converted", "d", null);
        var choice = new Finding("curves", Severity.Warning, "Curves", "d", null);
        var stop = new Finding("no-coordinate-system", Severity.Stop, "No system", "d", null);
        var r = R(note, choice, stop);
        var c = new LayerChoices();
        Assert.Single(LayerStatus.OpenNotes(r, c));
        Assert.Equal(1, LayerStatus.AcceptNotes(r, c));
        Assert.Equal(0, LayerStatus.AcceptNotes(r, c));
        Assert.Contains("Note accepted: Shapes are converted.", c.ReportLines());
        Assert.Equal(LayerState.NeedsYou, LayerStatus.Of(r, c));
        Assert.False(c.Settles(choice));
    }
}

public class AcceptNotesReviewTests
{
    private static CheckResult R(params Finding[] f) => new() { Layer = "L", Findings = f, Complete = true };
    private static readonly Finding Note = new("reproject-same-datum", Severity.Warning, "Shapes are converted", "d", null);

    [Fact]
    public void Accepting_by_keys_takes_only_the_notes_that_were_shown()
    {
        var r = R(Note, new Finding("reproject", Severity.Warning, "Another note", "d", null));
        var c = new LayerChoices();
        var first = LayerStatus.OpenNotes(r, c)[0].Key;
        Assert.Equal(1, LayerStatus.AcceptNotes(r, c, new[] { first }));
        Assert.Single(c.AcceptedNotes);
        Assert.Equal(0, LayerStatus.AcceptNotes(r, c, new[] { first, "another-look:f0" }));
    }

    [Fact]
    public void A_key_from_another_result_accepts_nothing()
    {
        var a = R(Note); var b = R(Note);
        var c = new LayerChoices();
        Assert.Equal(0, LayerStatus.AcceptNotes(b, c, LayerStatus.OpenNotes(a, c).Select(k => k.Key)));
        Assert.Empty(c.AcceptedNotes);
    }

    [Fact]
    public void A_layer_reads_ready_once_every_note_is_accepted()
    {
        var r = R(Note);
        var c = new LayerChoices();
        Assert.Equal(LayerState.ReadyWithNotes, LayerStatus.Of(r, c));
        LayerStatus.AcceptNotes(r, c);
        Assert.Equal(LayerState.Ready, LayerStatus.Of(r, c));
        Assert.Equal(LayerState.ReadyWithNotes, LayerStatus.Of(r, null));
    }

    [Fact]
    public void Accepting_notes_never_makes_a_layer_with_an_open_choice_ready()
    {
        var r = R(Note, new Finding("curves", Severity.Warning, "Curves", "d", null));
        var c = new LayerChoices();
        LayerStatus.AcceptNotes(r, c);
        Assert.Equal(LayerState.NeedsChoice, LayerStatus.Of(r, c));
    }
}

public class DateZoneTests
{
    private static Finding F(string code, string? subject) => new(code, Severity.Stop, "t", "d", null, subject);

    [Fact]
    public void A_zone_from_the_list_needs_a_yes_settles_the_finding_and_undo_opens_it()
    {
        var f = F("date-zone", "Surveyed");
        var c = new LayerChoices();
        var o = FixOptions.ForZone(f, "America/Los_Angeles")!;
        Assert.True(o.NeedsYes);
        Assert.False(c.Settles(f));
        Assert.Null(FixOptions.Apply(f, o, c));
        Assert.True(c.Settles(f));
        Assert.Contains(c.ReportLines(), l => l.Contains("Surveyed") && l.Contains("America/Los_Angeles") && l.Contains("the layer did not say"));
        FixOptions.Undo(f, c);
        Assert.False(c.Settles(f));
    }

    [Fact]
    public void A_zone_not_in_the_list_or_for_another_finding_is_refused()
    {
        Assert.Null(FixOptions.ForZone(F("date-zone", "A"), "Mars/Olympus"));
        Assert.Null(FixOptions.ForZone(F("curves", "A"), "UTC"));
        Assert.Null(FixOptions.ForZone(F("date-zone", null), "UTC"));
        var c = new LayerChoices();
        Assert.NotNull(FixOptions.Apply(F("date-zone", "A"), new FixOption("zone:Mars/Olympus", "x", "y", true), c));
        Assert.Empty(c.DateZones);
    }

    [Fact]
    public void The_list_holds_the_common_zones_first_and_the_rest_of_the_world_after()
    {
        Assert.Equal(FixOptions.CommonZones, FixOptions.AllZones.Take(FixOptions.CommonZones.Count));
        Assert.Contains("America/Sao_Paulo", FixOptions.AllZones);
        Assert.Contains("Asia/Tokyo", FixOptions.AllZones);
        Assert.Equal(FixOptions.AllZones.Count, FixOptions.AllZones.Distinct().Count());
    }

    [Fact]
    public void The_common_zones_are_real_and_almost_all_listed_zones_are()
    {
        // Names are only stored as text, and a machine's own zone database can lag or lead (a zone renamed or dropped), so the whole
        // list is checked loosely and the common ones strictly.
        foreach (var z in FixOptions.CommonZones) Assert.NotNull(TimeZoneInfo.FindSystemTimeZoneById(z));
        var known = FixOptions.AllZones.Count(z => { try { TimeZoneInfo.FindSystemTimeZoneById(z); return true; } catch (TimeZoneNotFoundException) { return false; } });
        Assert.True(known >= FixOptions.AllZones.Count * 0.9, $"{known} of {FixOptions.AllZones.Count} zones are known to this machine");
    }
}

public class DatumExtentTests
{
    [Fact]
    public void An_extent_in_another_system_is_never_used_as_it_is()
    {
        Assert.Equal(DatumExtentPlan.UseAsIs, DatumExtent.For(2231, 2231));
        Assert.Equal(DatumExtentPlan.ProjectFirst, DatumExtent.For(2231, 3857));
        Assert.Equal(DatumExtentPlan.ProjectFirst, DatumExtent.For(26917, 4326));
        Assert.Equal(DatumExtentPlan.UseAsIs, DatumExtent.For(3857, 102100));
    }

    [Fact]
    public void An_extent_or_layer_system_that_is_not_known_leaves_the_extent_out()
    {
        Assert.Equal(DatumExtentPlan.LeaveOut, DatumExtent.For(2231, null));
        Assert.Equal(DatumExtentPlan.LeaveOut, DatumExtent.For(2231, 0));
        Assert.Equal(DatumExtentPlan.LeaveOut, DatumExtent.For(null, 2231));
    }
}

public class DatumWidenTests
{
    [Fact]
    public void A_700_foot_layer_is_padded_around_its_centre()
    {
        var min = DatumExtent.MinSpanMetres / 0.3048006096; // US survey feet
        var w = DatumExtent.Widen(1000, 2000, 1700, 2500, min)!.Value;
        Assert.Equal(min, w.XMax - w.XMin, 6);
        Assert.Equal(min, w.YMax - w.YMin, 6);
        Assert.Equal(1350, (w.XMin + w.XMax) / 2, 6);
        Assert.Equal(2250, (w.YMin + w.YMax) / 2, 6);
    }

    [Fact]
    public void A_single_point_is_padded_too()
    {
        var w = DatumExtent.Widen(500000, 4400000, 500000, 4400000, 10000)!.Value;
        Assert.Equal(495000, w.XMin, 6); Assert.Equal(505000, w.XMax, 6);
        Assert.Equal(4395000, w.YMin, 6); Assert.Equal(4405000, w.YMax, 6);
    }

    [Fact]
    public void A_large_layer_is_left_as_it_is()
    {
        var w = DatumExtent.Widen(0, 0, 200000, 200000, 32808)!.Value;
        Assert.Equal((0.0, 0.0, 200000.0, 200000.0), w);
    }

    [Fact]
    public void Only_the_short_side_grows()
    {
        var w = DatumExtent.Widen(0, 0, 50000, 100, 10000)!.Value;
        Assert.Equal(0, w.XMin); Assert.Equal(50000, w.XMax);
        Assert.Equal(-4950, w.YMin, 6); Assert.Equal(5050, w.YMax, 6);
    }

    [Fact]
    public void An_extent_that_is_not_usable_gives_nothing()
    {
        Assert.Null(DatumExtent.Widen(double.NaN, 0, 1, 1, 10000));
        Assert.Null(DatumExtent.Widen(0, 0, double.PositiveInfinity, 1, 10000));
        Assert.Null(DatumExtent.Widen(5, 0, 1, 1, 10000));
    }
}

public class DatumNameTests
{
    [Fact]
    public void The_person_and_the_report_see_the_name_never_the_raw_identity()
    {
        const string raw = "(2231 to 4326, {\"srIn\":{\"wkid\":4269}})";
        var f = new Finding("transformation", Severity.Stop, "t", "d", null);
        var o = FixOptions.ForDatum(f, new[] { new DatumStepFacts(raw, "NAD_1983_To_WGS_1984_5 (1515)"), new DatumStepFacts(raw + "2", null) });
        Assert.DoesNotContain("srIn", o[0].WhatItDoes);
        Assert.DoesNotContain("srIn", o[1].WhatItDoes);
        Assert.Contains("step 2", o[1].WhatItDoes);
        var c = new LayerChoices();
        FixOptions.Apply(f, o[0], c);
        Assert.Equal(raw, c.DatumStep);
        Assert.Contains("Datum step to WGS 84: NAD_1983_To_WGS_1984_5 (1515).", c.ReportLines());
        Assert.DoesNotContain(c.ReportLines(), l => l.Contains("srIn"));
    }
}
