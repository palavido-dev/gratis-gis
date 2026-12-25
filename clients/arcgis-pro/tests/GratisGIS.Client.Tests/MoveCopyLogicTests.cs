// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class MoveStatesTests
{
    [Fact]
    public void A_layer_nobody_moved_may_only_start_copying()
    {
        Assert.Equal(new[] { MoveState.Copying }, MoveStates.NextFrom(null));
        Assert.False(MoveStates.CanGo(null, MoveState.Switched));
    }

    [Fact]
    public void Switching_needs_a_verified_copy_and_a_copying_layer_is_incomplete()
    {
        Assert.False(MoveStates.CanGo(MoveState.Copied, MoveState.Switched));
        Assert.True(MoveStates.CanGo(MoveState.Verified, MoveState.Switched));
        Assert.True(MoveStates.IsIncomplete(MoveState.Copying));
        Assert.False(MoveStates.IsIncomplete(MoveState.Copied));
    }

    [Fact]
    public void A_late_edit_sends_a_verified_layer_back_to_copying_and_a_switched_one_only_back()
    {
        Assert.True(MoveStates.CanGo(MoveState.Verified, MoveState.Copying));
        Assert.Equal(new[] { MoveState.SwitchedBack }, MoveStates.NextFrom(MoveState.Switched));
    }

    [Fact]
    public void Wire_names_round_trip_and_an_unknown_name_is_refused()
    {
        foreach (var s in Enum.GetValues<MoveState>()) Assert.Equal(s, MoveStates.Parse(MoveStates.Wire(s)));
        Assert.Null(MoveStates.Parse(null));
        Assert.Throws<FormatException>(() => MoveStates.Parse("done"));
    }

    [Fact]
    public void Release_is_an_action_only_an_abandoned_copy_has_and_not_a_state()
    {
        Assert.True(MoveStates.CanRelease(MoveState.Abandoned));
        foreach (var s in new MoveState?[] { null, MoveState.Copying, MoveState.Copied, MoveState.Verified, MoveState.Switched, MoveState.SwitchedBack })
            Assert.False(MoveStates.CanRelease(s));
        Assert.Contains("private", MoveStates.Words(MoveState.Abandoned));
    }

    [Fact]
    public void Open_states_match_the_servers_sharing_guard()
    {
        Assert.True(MoveStates.IsOpen(MoveState.Abandoned));
        Assert.False(MoveStates.IsOpen(MoveState.Switched));
        Assert.False(MoveStates.IsOpen(MoveState.SwitchedBack));
        Assert.False(MoveStates.IsOpen(null));
    }
}

public class OffsetWriterTests
{
    private static readonly TimeZoneInfo Zone = TimeZoneInfo.FindSystemTimeZoneById("America/Los_Angeles");

    // 2024-03-10 02:30 does not exist in Los Angeles. 2024-11-03 01:30 happens twice.
    private static readonly SourceTime Gap = SourceTime.Wall(new DateTime(2024, 3, 10, 2, 30, 0));
    private static readonly SourceTime Overlap = SourceTime.Wall(new DateTime(2024, 11, 3, 1, 30, 0));

    [Fact]
    public void An_ordinary_time_gets_the_offset_in_force()
    {
        var w = new OffsetWriter(Zone);
        var summer = w.Write(SourceTime.Wall(new DateTime(2024, 7, 1, 12, 0, 0)), "1").Value!.Value;
        var winter = w.Write(SourceTime.Wall(new DateTime(2024, 1, 1, 12, 0, 0)), "2").Value!.Value;
        Assert.Equal(TimeSpan.FromHours(-7), summer.Offset);
        Assert.Equal(TimeSpan.FromHours(-8), winter.Offset);
        Assert.Equal("2024-07-01T12:00:00-07:00", OffsetWriter.Iso(summer));
    }

    [Fact]
    public void A_value_already_in_utc_is_kept_as_the_instant_it_is_not_read_as_local_time()
    {
        var r = new OffsetWriter(Zone).Write(SourceTime.Utc(new DateTime(2024, 7, 1, 12, 0, 0)), "1");
        Assert.Equal(new DateTime(2024, 7, 1, 12, 0, 0, DateTimeKind.Utc), r.Value!.Value.UtcDateTime);
        Assert.Equal(TimeSpan.Zero, r.Value.Value.Offset);
        Assert.Equal(LocalTimeKind.Utc, r.Kind);
    }

    [Fact]
    public void A_utc_value_that_falls_in_the_local_gap_is_not_a_gap_row()
    {
        var w = new OffsetWriter(Zone);
        var r = w.Write(SourceTime.Utc(new DateTime(2024, 3, 10, 2, 30, 0)), "1");
        Assert.False(r.Stopped);
        Assert.Equal(0, w.GapRows);
    }

    [Fact]
    public void A_value_of_unknown_kind_stops_and_names_the_row()
    {
        var w = new OffsetWriter(Zone, GapChoice.AfterGap, OverlapChoice.First);
        var r = w.Write(SourceTime.Unknown(new DateTime(2024, 7, 1, 12, 0, 0)), "row 9");
        Assert.True(r.Stopped);
        Assert.Equal(LocalTimeKind.UnknownKind, r.Kind);
        Assert.Equal(new[] { "row 9" }, w.StoppedRows);
        Assert.Contains("1 value(s) of unknown kind", w.Summary());
    }

    [Fact]
    public void A_date_with_no_time_never_goes_through_the_clock_logic()
    {
        // Havana moves its clocks forward at midnight: 2024-03-10 00:00 does not exist there.
        var havana = TimeZoneInfo.FindSystemTimeZoneById("America/Havana");
        var midnight = SourceTime.Wall(new DateTime(2024, 3, 10, 0, 0, 0));
        Assert.True(new OffsetWriter(havana).Write(midnight, "1").Stopped);
        Assert.Equal("2024-03-10", OffsetWriter.WriteDateOnly(new DateOnly(2024, 3, 10)));
    }

    [Fact]
    public void A_time_in_the_gap_stops_and_names_the_row_until_a_choice_is_made()
    {
        var w = new OffsetWriter(Zone);
        var r = w.Write(Gap, "row 17");
        Assert.True(r.Stopped);
        Assert.Equal(LocalTimeKind.Gap, r.Kind);
        Assert.Equal(1, w.GapRows);
        Assert.Equal(new[] { "row 17" }, w.StoppedRows);
    }

    [Fact]
    public void A_gap_time_chosen_as_after_the_gap_lands_one_hour_later_on_the_clock()
    {
        var r = new OffsetWriter(Zone, GapChoice.AfterGap).Write(Gap, "1").Value!.Value;
        Assert.Equal(new DateTime(2024, 3, 10, 10, 30, 0, DateTimeKind.Utc), r.UtcDateTime);
        Assert.Equal(3, r.ToOffset(TimeSpan.FromHours(-7)).Hour);
    }

    [Fact]
    public void An_overlap_time_stops_unless_the_first_or_second_reading_was_chosen()
    {
        Assert.True(new OffsetWriter(Zone).Write(Overlap, "1").Stopped);
        var first = new OffsetWriter(Zone, overlap: OverlapChoice.First).Write(Overlap, "1").Value!.Value;
        var second = new OffsetWriter(Zone, overlap: OverlapChoice.Second).Write(Overlap, "1").Value!.Value;
        Assert.Equal(TimeSpan.FromHours(-7), first.Offset);
        Assert.Equal(TimeSpan.FromHours(-8), second.Offset);
        Assert.Equal(TimeSpan.FromHours(1), second.UtcDateTime - first.UtcDateTime);
    }

    [Fact]
    public void The_summary_says_what_was_written_and_how_many_rows_it_touched()
    {
        var w = new OffsetWriter(Zone, GapChoice.AfterGap, OverlapChoice.Second);
        w.Write(Gap, "1"); w.Write(Gap, "2"); w.Write(Overlap, "3");
        var s = w.Summary();
        Assert.Contains("2 time(s) that did not exist (read as the clock moved forward one hour)", s);
        Assert.Contains("1 time(s) that happened twice (read as the second time)", s);
    }

    [Fact]
    public void Only_the_first_twenty_stopped_rows_are_named()
    {
        var w = new OffsetWriter(Zone);
        for (var i = 0; i < 30; i++) w.Write(Gap, $"row {i}");
        Assert.Equal(20, w.StoppedRows.Count);
        Assert.Equal(30, w.GapRows);
    }
}

public class AttachmentPlannerTests
{
    private static readonly HashSet<string> Own = new() { "j1" };
    private static long _id;
    /// <summary>Tests name hashes with short labels ("h1"). A label becomes a real sha256 of its lower-case text, so equal labels are equal hashes whatever the case. Null stays null; a real hash stays; "!x" is kept as "x" (a bad hash on purpose).</summary>
    private static string? H(string? label) => label is null
        ? null
        : label.StartsWith('!') ? label[1..]
        : AttachmentPlanner.IsSha256(label) ? label.ToLowerInvariant()
        : Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(label.ToLowerInvariant()))).ToLowerInvariant();
    private static SourceAttachment S(string f, string n, long size, string? h, long? id = null) => new(f, "OID-" + f, id ?? ++_id, n, size, H(h));
    private static LedgerEntry L(string f, string n, long size, string? h, string? job = "j1") => new(Guid.NewGuid().ToString(), f, n, size, H(h), job);
    private static AttachmentPlan Plan(IEnumerable<SourceAttachment> s, IEnumerable<LedgerEntry> l, params string[] live) =>
        AttachmentPlanner.Plan(s, l, Own, new HashSet<string>(live.Length == 0 ? new[] { "a", "b", "f0", "f1", "f2", "f3", "f4" } : live));

    [Fact]
    public void A_file_the_portal_already_holds_with_the_same_hash_is_not_sent_again()
    {
        var p = Plan(new[] { S("a", "x.jpg", 10, "h1") }, new[] { L("a", "x.jpg", 10, "h1") });
        Assert.Empty(p.Upload);
        Assert.Single(p.AlreadyThere);
    }

    [Fact]
    public void Hashes_are_compared_ignoring_case()
    {
        var p = Plan(new[] { S("a", "x.jpg", 10, "ABCDEF") }, new[] { L("a", "x.jpg", 10, "abcdef") });
        Assert.Empty(p.Upload);
    }

    [Fact]
    public void A_person_s_file_of_the_same_name_and_size_never_counts_as_the_copy_of_a_different_file()
    {
        var p = Plan(new[] { S("a", "IMG_0001.jpg", 30_000_000, "src") }, new[] { L("a", "IMG_0001.jpg", 30_000_000, null, job: null) });
        Assert.Single(p.Upload);
        Assert.Empty(p.AlreadyThere);
    }

    [Fact]
    public void A_file_with_a_different_hash_and_the_same_name_and_size_is_uploaded()
    {
        var p = Plan(new[] { S("a", "IMG_0001.jpg", 10, "src") }, new[] { L("a", "IMG_0001.jpg", 10, "other") });
        Assert.Single(p.Upload);
    }

    [Fact]
    public void An_entry_with_no_hash_never_matches_so_its_file_is_uploaded_again_and_the_old_entry_is_held_until_then()
    {
        var old = L("a", "big.tif", 30_000_000, null, job: "j1");
        var p = Plan(new[] { S("a", "big.tif", 30_000_000, "src") }, new[] { old });
        Assert.Single(p.Upload);
        Assert.Empty(p.AlreadyThere);
        Assert.Empty(p.StaleIds());
        Assert.Equal(new[] { old.Id }, p.ReleasedAfterUpload(new HashSet<long> { p.Upload[0].AttachmentId }));
    }

    [Fact]
    public void One_ledger_entry_satisfies_only_one_source_file()
    {
        var p = Plan(new[] { S("a", "x.jpg", 10, "h1"), S("b", "x.jpg", 10, "h1") }, new[] { L("a", "x.jpg", 10, "h1") });
        Assert.Single(p.AlreadyThere);
        Assert.Equal("b", Assert.Single(p.Upload).FeatureKey);
    }

    [Fact]
    public void Two_identical_photos_on_one_record_each_use_up_one_ledger_entry()
    {
        var two = new[] { S("a", "IMG.jpg", 10, "h1"), S("a", "IMG.jpg", 10, "h1") };
        // Only one of them is on the portal: the other is uploaded, not skipped as the same file.
        var one = Plan(two, new[] { L("a", "IMG.jpg", 10, "h1") });
        Assert.Single(one.AlreadyThere);
        Assert.Single(one.Upload);
        // Both are there: nothing is uploaded and nothing is stale.
        var both = Plan(two, new[] { L("a", "IMG.jpg", 10, "h1"), L("a", "IMG (2).jpg", 10, "h1") });
        Assert.Equal(2, both.AlreadyThere.Count);
        Assert.Empty(both.Upload);
        Assert.Empty(both.StaleIds());
        // A third copy on the portal (the source lost one) is the only stale file.
        var extra = Plan(two, new[] { L("a", "IMG.jpg", 10, "h1"), L("a", "IMG (2).jpg", 10, "h1"), L("a", "IMG (3).jpg", 10, "h1") });
        Assert.Empty(extra.Upload);
        Assert.Single(extra.StaleIds());
    }

    [Fact]
    public void A_file_renamed_in_the_source_matches_by_content_and_keeps_its_old_portal_name()
    {
        var there = L("a", "old name.jpg", 10, "h1");
        var p = Plan(new[] { S("a", "new name.jpg", 10, "h1") }, new[] { there });
        Assert.Empty(p.Upload);
        Assert.Single(p.AlreadyThere);
        Assert.Empty(p.StaleIds());
        Assert.Empty(p.Renamed);
    }

    [Fact]
    public void This_moves_own_upload_is_matched_before_a_file_a_person_added()
    {
        var person = L("a", "mine.jpg", 10, "h1", job: null);
        var copy = L("a", "IMG.jpg", 10, "h1", job: "j1");
        // The person's file is listed first on purpose: it must still not be the one the source file is matched to.
        var p = Plan(new[] { S("a", "IMG.jpg", 10, "h1") }, new[] { person, copy });
        Assert.Empty(p.Upload);
        Assert.Single(p.AlreadyThere);
        // The copy is the match, so it is not stale and is not removed; the person's file is never in the stale list.
        Assert.Empty(p.StaleIds());
    }

    [Fact]
    public void A_file_of_an_earlier_move_is_not_matched_before_this_moves_own_upload()
    {
        var earlier = L("a", "old.jpg", 10, "h1", job: "j0");
        var copy = L("a", "IMG.jpg", 10, "h1", job: "j1");
        var p = Plan(new[] { S("a", "IMG.jpg", 10, "h1") }, new[] { earlier, copy });
        Assert.Empty(p.Upload);
        Assert.Empty(p.StaleIds());
    }

    [Theory]
    [InlineData("!")]
    [InlineData("! ")]
    [InlineData("!abc")]
    [InlineData("!zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz")]
    [InlineData("!00000000000000000000000000000000000000000000000000000000000000000")]
    public void A_blank_or_badly_formed_source_hash_is_unreadable_and_the_person_is_told(string bad)
    {
        var p = Plan(new[] { S("a", "x.jpg", 2_500_000, bad) }, Array.Empty<LedgerEntry>());
        Assert.True(p.Stops);
        Assert.Single(p.Unreadable);
        Assert.Empty(p.Upload);
        var m = Assert.Single(p.Messages());
        Assert.Contains("Record OID-a", m);
        Assert.Contains("x.jpg (2.4 MB)", m);
        Assert.Contains("invalid content check", m);
        Assert.Contains("Nothing was sent", m);
    }

    [Fact]
    public void A_good_hash_in_either_case_is_accepted()
    {
        Assert.True(AttachmentPlanner.IsSha256(new string('a', 64)));
        Assert.True(AttachmentPlanner.IsSha256(new string('F', 64)));
        Assert.False(AttachmentPlanner.IsSha256(null));
        Assert.False(AttachmentPlanner.IsSha256(""));
    }

    [Fact]
    public void A_source_file_that_could_not_be_read_stops_the_plan_and_uploads_nothing()
    {
        var p = Plan(new[] { S("a", "ok.jpg", 1, "h1"), S("a", "bad.jpg", 1, null) }, Array.Empty<LedgerEntry>());
        Assert.True(p.Stops);
        Assert.Single(p.Unreadable);
        Assert.Empty(p.Upload);
    }

    [Fact]
    public void An_unreadable_file_message_names_the_record_the_file_and_what_to_do()
    {
        var p = Plan(new[] { S("a", "bad.jpg", 2_500_000, null) }, Array.Empty<LedgerEntry>());
        var m = Assert.Single(p.Messages());
        Assert.Contains("Record OID-a", m);
        Assert.Contains("bad.jpg (2.4 MB)", m);
        Assert.Contains("check that the file opens", m);
    }

    // ---- clean-up safety: a stopped plan has an empty AlreadyThere, which must never read as "everything is stale"

    [Fact]
    public void A_stopped_plan_has_no_stale_list_and_the_clean_up_refuses_it()
    {
        var ledger = new[] { L("a", "x.jpg", 10, "h1"), L("a", "y.jpg", 10, "h2") };
        var p = Plan(new[] { S("a", "x.jpg", 10, "h1"), S("a", "bad.jpg", 1, null) }, ledger);
        Assert.True(p.Stops);
        Assert.Empty(p.AlreadyThere);
        Assert.Null(p.Stale);
        Assert.Throws<InvalidOperationException>(() => p.StaleIds());
    }

    [Fact]
    public void Stale_is_what_this_layers_own_runs_put_there_and_the_source_no_longer_has()
    {
        var kept = L("a", "x.jpg", 10, "h1");
        var gone = L("a", "old.jpg", 10, "h9");
        var p = Plan(new[] { S("a", "x.jpg", 10, "h1") }, new[] { kept, gone });
        Assert.Equal(new[] { gone.Id }, p.StaleIds());
    }

    [Fact]
    public void A_file_a_person_added_or_another_run_uploaded_is_never_stale()
    {
        var mine = L("a", "mine.jpg", 10, "h2", job: null);
        var other = L("a", "other.jpg", 10, "h3", job: "someone-elses");
        var p = Plan(new[] { S("a", "x.jpg", 10, "h1") }, new[] { mine, other });
        Assert.Empty(p.StaleIds());
    }

    [Fact]
    public void A_file_on_a_feature_the_source_no_longer_has_is_not_stale_it_is_the_servers_orphan_clean_up()
    {
        var p = Plan(new[] { S("a", "x.jpg", 10, "h1") }, new[] { L("zzz", "x.jpg", 10, "h1") }, "a");
        Assert.Empty(p.StaleIds());
    }

    // ---- name clashes: the second file is stored under a numbered name, the same on every run

    [Fact]
    public void Two_files_with_one_name_on_one_record_are_both_kept_and_the_second_is_numbered()
    {
        var p = Plan(new[] { S("a", "IMG_0001.jpg", 1, "h1", id: 1), S("a", "IMG_0001.jpg", 2, "h2", id: 2) }, Array.Empty<LedgerEntry>());
        Assert.False(p.Stops);
        Assert.Equal(new[] { "IMG_0001.jpg", "IMG_0001 (2).jpg" }, p.Upload.Select(u => u.FileName).ToArray());
        var r = Assert.Single(p.Renamed);
        Assert.Equal("IMG_0001.jpg", r.OriginalName);
        Assert.Contains("Record OID-a: the record already holds a file called IMG_0001.jpg, so this one (2 bytes) is stored as IMG_0001 (2).jpg", Assert.Single(p.Messages()));
    }

    [Fact]
    public void The_numbered_name_is_the_same_whatever_order_the_source_lists_the_files_in()
    {
        var one = S("a", "IMG.jpg", 1, "h1", id: 5);
        var two = S("a", "IMG.jpg", 2, "h2", id: 9);
        var p1 = Plan(new[] { one, two }, Array.Empty<LedgerEntry>());
        var p2 = Plan(new[] { two, one }, Array.Empty<LedgerEntry>());
        Assert.Equal(p1.Upload.Select(u => (u.AttachmentId, u.FileName)).OrderBy(x => x.AttachmentId), p2.Upload.Select(u => (u.AttachmentId, u.FileName)).OrderBy(x => x.AttachmentId));
    }

    [Fact]
    public void A_resumed_move_does_not_upload_the_numbered_file_twice()
    {
        var src = new[] { S("a", "IMG.jpg", 1, "h1", id: 1), S("a", "IMG.jpg", 2, "h2", id: 2) };
        var first = Plan(src, Array.Empty<LedgerEntry>());
        // The run stopped after uploading both; the portal now holds them under the names the plan chose.
        var ledger = first.Upload.Select(u => L(u.FeatureKey, u.FileName, u.SizeBytes, u.Sha256)).ToArray();
        var second = Plan(src, ledger);
        Assert.Empty(second.Upload);
        Assert.Equal(2, second.AlreadyThere.Count);
        Assert.Empty(second.StaleIds());
    }

    [Fact]
    public void A_number_is_skipped_when_a_file_already_has_that_name()
    {
        var p = Plan(new[] { S("a", "IMG.jpg", 1, "h1", id: 1), S("a", "IMG.jpg", 2, "h2", id: 2), S("a", "IMG (2).jpg", 3, "h3", id: 3) }, Array.Empty<LedgerEntry>());
        Assert.Equal(3, p.Upload.Select(u => u.FileName).Distinct(StringComparer.OrdinalIgnoreCase).Count());
        Assert.Contains(p.Upload, u => u.FileName == "IMG (3).jpg");
        Assert.Contains(p.Upload, u => u.FileName == "IMG (2).jpg" && u.AttachmentId == 3);
    }

    [Fact]
    public void Names_that_differ_only_in_case_clash_and_a_name_with_no_extension_is_numbered_at_the_end()
    {
        var p = Plan(new[] { S("a", "Readme", 1, "h1", id: 1), S("a", "README", 2, "h2", id: 2) }, Array.Empty<LedgerEntry>());
        Assert.Contains(p.Upload, u => u.FileName == "README (2)");
    }

    // ---- earlier moves: only the move in progress may have stale files

    [Fact]
    public void A_file_an_earlier_move_uploaded_is_never_stale_even_when_the_source_no_longer_has_it()
    {
        var earlierMove = L("a", "gone.jpg", 10, "h9", job: "old-move-job");
        var thisMove = L("a", "gone-too.jpg", 10, "h8", job: "j1");
        var p = Plan(new[] { S("a", "x.jpg", 10, "h1") }, new[] { earlierMove, thisMove, L("a", "x.jpg", 10, "h1") });
        Assert.Equal(new[] { thisMove.Id }, p.StaleIds());
    }

    [Fact]
    public void The_jobs_of_the_current_move_start_at_the_last_copying_step_from_nothing_abandoned_or_switched_back()
    {
        var history = new[]
        {
            new MoveStepInfo(MoveState.Copying, null, null),
            new MoveStepInfo(MoveState.Copied, MoveState.Copying, "first-move"),
            new MoveStepInfo(MoveState.Verified, MoveState.Copied, "first-move"),
            new MoveStepInfo(MoveState.Switched, MoveState.Verified, "first-move"),
            new MoveStepInfo(MoveState.SwitchedBack, MoveState.Switched, null),
            new MoveStepInfo(MoveState.Copying, MoveState.SwitchedBack, null),
            new MoveStepInfo(MoveState.Copied, MoveState.Copying, "second-move"),
            new MoveStepInfo(MoveState.Copying, MoveState.Copied, null),
        };
        var jobs = MoveRuns.CurrentMoveJobs(history, "running-now");
        Assert.Equal(new[] { "running-now", "second-move" }, jobs.OrderBy(x => x).ToArray());
        Assert.DoesNotContain("first-move", jobs);
    }

    [Fact]
    public void A_restart_inside_one_move_keeps_the_runs_of_that_move()
    {
        var history = new[]
        {
            new MoveStepInfo(MoveState.Copying, null, null),
            new MoveStepInfo(MoveState.Copied, MoveState.Copying, "run-1"),
            new MoveStepInfo(MoveState.Copying, MoveState.Copied, null),
        };
        Assert.Equal(new[] { "run-1" }, MoveRuns.CurrentMoveJobs(history, null).ToArray());
    }

    [Fact]
    public void An_abandoned_move_s_jobs_are_not_part_of_the_next_move()
    {
        var history = new[]
        {
            new MoveStepInfo(MoveState.Copying, null, null),
            new MoveStepInfo(MoveState.Copied, MoveState.Copying, "dead"),
            new MoveStepInfo(MoveState.Abandoned, MoveState.Copied, null),
            new MoveStepInfo(MoveState.Copying, MoveState.Abandoned, null),
        };
        Assert.Empty(MoveRuns.CurrentMoveJobs(history, null));
    }

    // ---- the source changes between runs: matching follows the content, not the number

    private static (SourceAttachment[] Src, LedgerEntry[] Ledger) ThreeIdenticalNames(long size = 10, bool big = false)
    {
        var src = new[]
        {
            S("a", "IMG.jpg", size, "hA", id: 1), S("a", "IMG.jpg", size, "hB", id: 2), S("a", "IMG.jpg", size, "hC", id: 3),
        };
        var first = Plan(src, Array.Empty<LedgerEntry>());
        var ledger = first.Upload.Select(u => L(u.FeatureKey, u.FileName, u.SizeBytes, big ? null : u.Sha256)).ToArray();
        return (src, ledger);
    }

    [Fact]
    public void A_file_removed_from_the_middle_of_a_group_uploads_nothing_and_removes_only_that_file()
    {
        var (src, ledger) = ThreeIdenticalNames();
        var remaining = new[] { src[0], src[2] };
        var p = Plan(remaining, ledger);
        Assert.Empty(p.Upload);
        Assert.Equal(2, p.AlreadyThere.Count);
        var stale = ledger.Single(l => l.Sha256 == H("hB"));
        Assert.Equal(new[] { stale.Id }, p.StaleIds());
    }

    [Fact]
    public void A_file_removed_from_the_front_of_a_group_does_not_shift_the_others()
    {
        var (src, ledger) = ThreeIdenticalNames();
        var p = Plan(new[] { src[1], src[2] }, ledger);
        Assert.Empty(p.Upload);
        Assert.Equal(new[] { ledger.Single(l => l.Sha256 == H("hA")).Id }, p.StaleIds());
    }

    [Fact]
    public void A_file_added_to_a_group_is_the_only_upload_and_takes_a_free_number()
    {
        var (src, ledger) = ThreeIdenticalNames();
        var added = S("a", "IMG.jpg", 10, "hD", id: 4);
        var p = Plan(src.Append(added), ledger);
        var up = Assert.Single(p.Upload);
        Assert.Equal("IMG (4).jpg", up.FileName);
        Assert.Empty(p.StaleIds());
    }

    [Fact]
    public void A_file_removed_from_a_group_of_big_files_is_found_by_its_hash_like_any_other()
    {
        var (src, ledger) = ThreeIdenticalNames(30_000_000);
        var p = Plan(new[] { src[1], src[2] }, ledger);
        Assert.Empty(p.Upload);
        Assert.Equal(2, p.AlreadyThere.Count);
        Assert.Equal(new[] { ledger.Single(l => l.Sha256 == H("hA")).Id }, p.StaleIds());
    }

    [Fact]
    public void A_big_file_never_loses_its_copy_when_a_removed_file_of_the_same_size_had_the_plain_name()
    {
        // Run 1 stored A as BIG.tif and B as BIG (2).tif, both with their hashes. A is removed from the source.
        var a = L("a", "BIG.tif", 30_000_000, "hA");
        var b = L("a", "BIG (2).tif", 30_000_000, "hB");
        var p = Plan(new[] { S("a", "BIG.tif", 30_000_000, "hB") }, new[] { a, b });
        Assert.Empty(p.Upload);
        Assert.Single(p.AlreadyThere);
        Assert.Equal(new[] { a.Id }, p.StaleIds());
    }

    [Fact]
    public void A_file_being_replaced_is_not_stale_until_its_new_copy_is_confirmed()
    {
        var old = L("a", "IMG.jpg", 10, "old-hash");
        var changed = S("a", "IMG.jpg", 10, "new-hash", id: 7);
        var p = Plan(new[] { changed }, new[] { old });
        Assert.Single(p.Upload);
        Assert.Empty(p.StaleIds());
        Assert.Empty(p.ReleasedAfterUpload(new HashSet<long>()));
    }

    [Fact]
    public void When_the_upload_fails_in_between_the_old_copy_is_kept()
    {
        var old = L("a", "IMG.jpg", 10, "old-hash");
        var p = Plan(new[] { S("a", "IMG.jpg", 10, "new-hash", id: 7) }, new[] { old });
        // Another file uploaded fine, this one did not.
        Assert.Empty(p.ReleasedAfterUpload(new HashSet<long> { 99 }));
    }

    [Fact]
    public void Once_the_new_copy_is_confirmed_the_old_one_is_released()
    {
        var old = L("a", "IMG.jpg", 10, "old-hash");
        var p = Plan(new[] { S("a", "IMG.jpg", 10, "new-hash", id: 7) }, new[] { old });
        Assert.Equal(new[] { old.Id }, p.ReleasedAfterUpload(new HashSet<long> { 7 }));
    }

    [Fact]
    public void A_file_with_nothing_coming_in_its_place_is_stale_at_once()
    {
        var gone = L("a", "old.jpg", 10, "h9");
        var p = Plan(new[] { S("a", "x.jpg", 10, "h1") }, new[] { gone, L("a", "x.jpg", 10, "h1") });
        Assert.Contains(gone.Id, p.StaleIds());
    }

    [Fact]
    public void The_next_run_after_a_confirmed_replacement_sees_the_old_file_as_plain_stale()
    {
        var old = L("a", "IMG.jpg", 10, "old-hash");
        var nw = L("a", "IMG (2).jpg", 10, "new-hash");
        var p = Plan(new[] { S("a", "IMG.jpg", 10, "new-hash", id: 7) }, new[] { old, nw });
        Assert.Empty(p.Upload);
        Assert.Equal(new[] { old.Id }, p.StaleIds());
    }

    // ---- stale files on a record wait for every upload on that record

    [Fact]
    public void A_stale_file_is_held_while_any_upload_on_its_record_is_still_to_do_even_under_another_name()
    {
        // The source renamed the file: nothing shares a name with the old copy, but both are on one record.
        var old = L("a", "before.tif", 10, "h-old");
        var p = Plan(new[] { S("a", "after.tif", 10, "h-new", id: 5) }, new[] { old });
        Assert.Empty(p.StaleIds());
        Assert.Empty(p.ReleasedAfterUpload(new HashSet<long>()));
        Assert.Equal(new[] { old.Id }, p.ReleasedAfterUpload(new HashSet<long> { 5 }));
    }

    [Fact]
    public void One_failed_upload_on_a_record_keeps_every_stale_file_on_that_record()
    {
        var o1 = L("a", "one.tif", 10, "h1");
        var o2 = L("a", "two.tif", 10, "h2");
        var p = Plan(new[] { S("a", "n1.tif", 10, "h3", id: 1), S("a", "n2.tif", 10, "h4", id: 2) }, new[] { o1, o2 });
        Assert.Empty(p.ReleasedAfterUpload(new HashSet<long> { 1 }));
        Assert.Equal(2, p.ReleasedAfterUpload(new HashSet<long> { 1, 2 }).Count);
    }

    [Fact]
    public void A_stale_file_on_a_record_with_nothing_to_upload_is_stale_at_once_and_other_records_do_not_hold_it()
    {
        var gone = L("a", "old.jpg", 10, "h9");
        var p = Plan(new[] { S("a", "x.jpg", 10, "h1"), S("b", "new.jpg", 10, "h2") }, new[] { gone, L("a", "x.jpg", 10, "h1") });
        Assert.Contains(gone.Id, p.StaleIds());
    }

    // ---- names on the portal record

    [Fact]
    public void A_number_a_person_already_used_on_the_portal_record_is_left_out()
    {
        var mine = L("a", "IMG (2).jpg", 10, "person", job: null);
        var p = Plan(new[] { S("a", "IMG.jpg", 1, "h1", id: 1), S("a", "IMG.jpg", 2, "h2", id: 2) }, new[] { mine, L("a", "IMG.jpg", 99, "gone") });
        Assert.Contains(p.Upload, u => u.FileName == "IMG (3).jpg");
        Assert.DoesNotContain(p.Upload, u => u.FileName == "IMG (2).jpg");
    }

    [Fact]
    public void A_name_a_person_used_on_the_record_pushes_a_new_file_to_a_numbered_name()
    {
        var mine = L("a", "IMG.jpg", 10, "person", job: null);
        var p = Plan(new[] { S("a", "IMG.jpg", 1, "h1") }, new[] { mine });
        Assert.Equal("IMG (2).jpg", Assert.Single(p.Upload).FileName);
        Assert.Empty(p.StaleIds());
    }

    [Fact]
    public void A_resumed_run_sends_only_what_is_still_missing()
    {
        var src = Enumerable.Range(0, 5).Select(i => S("f" + i, "p.jpg", 5, "h" + i)).ToArray();
        var ledger = src.Take(3).Select(s => L(s.FeatureKey, s.FileName, s.SizeBytes, s.Sha256)).ToArray();
        var p = Plan(src, ledger);
        Assert.False(p.Stops);
        Assert.Equal(new[] { "f3", "f4" }, p.Upload.Select(u => u.FeatureKey).ToArray());
    }
}

public class MoveSizesTests
{
    private static SizeFacts Ok() => new(1L << 30, 1L << 30, 5L << 30, 100L << 30, QuotaFacts.Free(50L << 30));

    [Fact]
    public void Plenty_of_room_gives_no_findings() => Assert.Empty(MoveSizes.Check(Ok()));

    [Fact]
    public void An_export_over_the_upload_limit_is_sent_in_parts_not_refused()
    {
        var f = Assert.Single(MoveSizes.Check(Ok() with { UploadLimitBytes = 512L << 20 }));
        Assert.Equal("upload-too-big", f.Code);
        Assert.False(f.Stops);
    }

    [Fact]
    public void Too_little_disk_or_quota_stops_before_anything_is_copied()
    {
        Assert.Contains(MoveSizes.Check(Ok() with { FreeDiskBytes = 1L << 30 }), x => x.Code == "disk-short" && x.Stops);
        Assert.Contains(MoveSizes.Check(Ok() with { Quota = QuotaFacts.Free(1L << 30) }), x => x.Code == "quota-short" && x.Stops);
    }

    [Fact]
    public void Every_size_nobody_read_is_a_stop_not_a_pass()
    {
        var codes = MoveSizes.Check(new SizeFacts(null, null, null, null, QuotaFacts.Unread)).Select(x => x.Code).ToArray();
        Assert.Equal(new[] { "export-unread", "attachments-unread", "upload-limit-unread", "disk-unread", "quota-unread" }, codes);
        Assert.All(MoveSizes.Check(new SizeFacts(null, null, null, null, QuotaFacts.Unread)), x => Assert.True(x.Stops));
    }

    [Fact]
    public void An_attachment_total_that_could_not_be_read_is_not_zero()
    {
        var f = Assert.Single(MoveSizes.Check(Ok() with { AttachmentBytes = null }));
        Assert.Equal("attachments-unread", f.Code);
        Assert.True(f.Stops);
    }

    [Fact]
    public void A_default_quota_is_unread_not_no_quota()
    {
        Assert.False(default(QuotaFacts).Read);
        Assert.Contains(MoveSizes.Check(Ok() with { Quota = default }), x => x.Code == "quota-unread");
    }

    [Fact]
    public void An_org_that_says_it_has_no_quota_passes_the_quota_check() =>
        Assert.Empty(MoveSizes.Check(Ok() with { Quota = QuotaFacts.NoQuota }));
}

public class AbandonedCopyCheckTests
{
    private static CheckResult Eval(MoveState state) => MoveCheck.Evaluate(new LayerFacts
    {
        Name = "Parcels", FeatureCount = 1, SourceWkid = 4326,
        Fields = new[] { new FieldFacts("NAME", FieldKind.Text, 40, OverLongText: 0) },
        Versioning = new VersionFacts(VersioningKind.None, true, Array.Empty<VersionInfo>()),
        Relationships = Array.Empty<RelationshipFacts>(), AttachmentsRead = true, PortalListsCompared = true,
        ExistingCopies = new[] { new ExistingCopy("i1", "Parcels", "Dana", new DateTime(2026, 12, 1), state) },
        Environment = new EnvironmentFacts(100L << 30, 1L << 20, null, null),
    });

    [Fact]
    public void An_abandoned_copy_is_not_offered_as_already_moved_and_the_person_is_told_it_stays_private()
    {
        var r = Eval(MoveState.Abandoned);
        Assert.DoesNotContain(r.Findings, x => x.Code == "already-moved");
        var f = Assert.Single(r.Findings, x => x.Code == "abandoned-copy");
        Assert.Contains("stays private until you release it", f.Detail);
        Assert.Contains("missing rows", f.Detail);
    }

    [Fact]
    public void A_switched_back_copy_keeps_its_own_wording()
    {
        var r = Eval(MoveState.SwitchedBack);
        Assert.Contains(r.Findings, x => x.Code == "moved-before");
        Assert.DoesNotContain(r.Findings, x => x.Code == "abandoned-copy");
    }
}
