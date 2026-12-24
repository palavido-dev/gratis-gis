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
    private static readonly DateTime Gap = new(2024, 3, 10, 2, 30, 0, DateTimeKind.Unspecified);
    private static readonly DateTime Overlap = new(2024, 11, 3, 1, 30, 0, DateTimeKind.Unspecified);

    [Fact]
    public void An_ordinary_time_gets_the_offset_in_force()
    {
        var w = new OffsetWriter(Zone);
        var summer = w.Write(new DateTime(2024, 7, 1, 12, 0, 0), "1").Value!.Value;
        var winter = w.Write(new DateTime(2024, 1, 1, 12, 0, 0), "2").Value!.Value;
        Assert.Equal(TimeSpan.FromHours(-7), summer.Offset);
        Assert.Equal(TimeSpan.FromHours(-8), winter.Offset);
        Assert.Equal("2024-07-01T12:00:00-07:00", OffsetWriter.Iso(summer));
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
    public void The_summary_says_what_was_chosen_and_how_many_rows_it_touched()
    {
        var w = new OffsetWriter(Zone, GapChoice.AfterGap, OverlapChoice.Second);
        w.Write(Gap, "1"); w.Write(Gap, "2"); w.Write(Overlap, "3");
        var s = w.Summary();
        Assert.Contains("2 time(s) that did not exist (read as just after the gap)", s);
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
    private static SourceAttachment S(string f, string n, long size, string? h) => new(f, n, size, h);
    private static LedgerEntry L(string f, string n, long size, string? h, string? job = "j1") => new(Guid.NewGuid().ToString(), f, n, size, h, job);

    [Fact]
    public void A_file_the_portal_already_holds_with_the_same_hash_is_not_sent_again()
    {
        var p = AttachmentPlanner.Plan(new[] { S("a", "x.jpg", 10, "h1") }, new[] { L("a", "x.jpg", 10, "h1") });
        Assert.Empty(p.Upload);
        Assert.Single(p.AlreadyThere);
    }

    [Fact]
    public void A_missing_file_and_a_changed_file_are_uploaded()
    {
        var p = AttachmentPlanner.Plan(
            new[] { S("a", "new.jpg", 10, "h1"), S("b", "x.jpg", 10, "h2") },
            new[] { L("b", "x.jpg", 10, "old") });
        Assert.Equal(new[] { "new.jpg", "x.jpg" }, p.Upload.Select(u => u.FileName).OrderBy(x => x).ToArray());
    }

    [Fact]
    public void A_file_with_no_hash_is_matched_by_name_and_size_and_reported_never_skipped_silently()
    {
        var p = AttachmentPlanner.Plan(new[] { S("a", "big.tif", 30_000_000, null) }, new[] { L("a", "big.tif", 30_000_000, null) });
        Assert.Empty(p.Upload);
        Assert.Single(p.MatchedWithoutHash);
    }

    [Fact]
    public void A_file_with_no_hash_and_a_different_size_is_uploaded()
    {
        var p = AttachmentPlanner.Plan(new[] { S("a", "big.tif", 30_000_001, null) }, new[] { L("a", "big.tif", 30_000_000, null) });
        Assert.Single(p.Upload);
    }

    [Fact]
    public void Two_files_with_one_name_on_one_feature_are_a_clash()
    {
        var p = AttachmentPlanner.Plan(new[] { S("a", "x.jpg", 1, "h1"), S("a", "x.jpg", 2, "h2") }, Array.Empty<LedgerEntry>());
        Assert.Equal(new[] { "a: x.jpg" }, p.NameClashes);
    }

    [Fact]
    public void A_resumed_run_sends_only_what_is_still_missing()
    {
        var src = Enumerable.Range(0, 5).Select(i => S("f" + i, "p.jpg", 5, "h" + i)).ToArray();
        var ledger = src.Take(3).Select(s => L(s.FeatureKey, s.FileName, s.SizeBytes, s.Sha256)).ToArray();
        var p = AttachmentPlanner.Plan(src, ledger);
        Assert.Equal(new[] { "f3", "f4" }, p.Upload.Select(u => u.FeatureKey).ToArray());
    }
}

public class MoveSizesTests
{
    private static SizeFacts Ok() => new(1L << 30, 1L << 30, 5L << 30, 100L << 30, 50L << 30);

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
        Assert.Contains(MoveSizes.Check(Ok() with { QuotaFreeBytes = 1L << 30 }), x => x.Code == "quota-short" && x.Stops);
    }

    [Fact]
    public void A_size_nobody_read_is_a_stop_not_a_pass()
    {
        var codes = MoveSizes.Check(new SizeFacts(1, 1, null, null, null, QuotaRead: false)).Select(x => x.Code).ToArray();
        Assert.Equal(new[] { "upload-limit-unread", "disk-unread", "quota-unread" }, codes);
    }

    [Fact]
    public void An_org_with_no_quota_passes_the_quota_check() =>
        Assert.Empty(MoveSizes.Check(Ok() with { QuotaFreeBytes = null }));
}

public class AbandonedCopyCheckTests
{
    [Fact]
    public void An_abandoned_copy_is_not_offered_as_already_moved()
    {
        var f = new LayerFacts
        {
            Name = "Parcels", FeatureCount = 1, SourceWkid = 4326,
            Fields = new[] { new FieldFacts("NAME", FieldKind.Text, 40, OverLongText: 0) },
            Versioning = new VersionFacts(VersioningKind.None, true, Array.Empty<VersionInfo>()),
            Relationships = Array.Empty<RelationshipFacts>(), AttachmentsRead = true, PortalListsCompared = true,
            ExistingCopies = new[] { new ExistingCopy("i1", "Parcels", "Dana", new DateTime(2026, 12, 1), MoveState.Abandoned) },
            Environment = new EnvironmentFacts(100L << 30, 1L << 20, null, null),
        };
        var r = MoveCheck.Evaluate(f);
        Assert.DoesNotContain(r.Findings, x => x.Code == "already-moved");
        Assert.Contains(r.Findings, x => x.Code == "moved-before");
    }
}
