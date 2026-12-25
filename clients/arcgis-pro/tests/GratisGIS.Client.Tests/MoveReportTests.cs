// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class MoveReportTests
{
    private static string H(char c) => new string(c, 64);

    private static ComparisonReport Matching(string? digest = "3:abc", long version = 7, string[]? leftOut = null, params string[] ignored)
    {
        var rows = new[] { new RowHashPair("a", H('1'), H('a')), new RowHashPair("b", H('2'), H('b')), new RowHashPair("c", H('3'), H('c')) };
        return RowComparison.Compare(rows, rows, false, new PortalVersions(version, version), new SourceMarkers("m", "m"), ignored)
            with
            {
                SourceDigest = digest, LeftOutFields = leftOut ?? Array.Empty<string>(),
                CheckedFieldCount = 5, HasShapes = true, HasDateFields = false,
            };
    }

    private static PhotoResult Photos(int notes = 0, int orphans = 0, string run = "run1", string job = "job1") =>
        new(4, 1, Enumerable.Range(0, notes).Select(n => $"note {n}").ToList(), 0, 0,
            Enumerable.Range(0, orphans).Select(n => new LedgerEntry("f" + n, "key" + n, $"p{n}.jpg", 10, null, null)).ToList())
        { RunId = run, CopyJobId = job };

    private static FileComparison Files(long source = 5, long portal = 5, bool matches = true, string run = "run1", string job = "job1", bool reread = true) => new(source, portal, matches, run, job, null, reread);

    private static CheckOutcome Check(ComparisonReport? r = null, string run = "run1", string job = "job1") =>
        new(r ?? Matching(), null) { RunId = run, CopyJobId = job };

    private static MoveReportInput Good() => new("Parcels", new CopyRunResult("run1", "job1", false, null, 3, false), Photos(), Check(),
        new SourceFingerprint("run1", "3:abc"),
        new[] { new AcceptedWarning("Shapes are stored in WGS 84", "from coordinate system 2227") }, new[] { "Units" },
        Files: Files(), PortalVersionAfterCopy: 7);

    private static string Text(MoveReportInput i) => string.Join("\n", MoveReport.Lines(i));

    [Fact]
    public void Everything_in_place_is_proven_and_the_headline_names_exactly_what_matched_with_counts()
    {
        var i = Good() with { Check = Check(Matching("3:abc", 7, new[] { "Notes" }, "2 text value(s) were empty or only spaces.")) };
        Assert.Empty(MoveReport.Problems(i));
        Assert.Equal(MoveVerdict.ProvenEqual, MoveReport.Verdict(i));
        var lines = MoveReport.Lines(i);
        Assert.Equal("Kept Parcels: all 3 rows, their values in 5 checked field(s), their shapes, and their 5 files match the source.", lines[0]);
        Assert.StartsWith("Not compared: the fields Notes", lines[1]);
        Assert.StartsWith("Changed on import: 2 kind(s)", lines[2]);
        Assert.StartsWith("Warnings accepted before the copy: 1", lines[3]);
        var text = Text(i);
        Assert.Contains("2 text value(s) were empty or only spaces.", text);
        Assert.Contains("from coordinate system 2227", text);
        Assert.Contains("1 whole number field(s) are stored as numbers: Units.", text);
        Assert.DoesNotContain("proven equal to the source", text);
        Assert.Contains("Not part of this check", text);
    }

    [Fact]
    public void A_layer_with_nothing_left_out_or_changed_says_so()
    {
        var i = Good() with { NumberFields = Array.Empty<string>(), AcceptedWarnings = Array.Empty<AcceptedWarning>(), Check = Check(Matching() with { HasShapes = false }), Files = Files(0, 0) };
        var lines = MoveReport.Lines(i);
        Assert.Equal("Kept Parcels: all 3 rows and their values in 5 checked field(s) match the source.", lines[0]);
        Assert.Contains("no fields were left out", lines[1]);
        Assert.Equal("Changed on import: nothing was found.", lines[2]);
        Assert.Equal("Warnings accepted before the copy: none.", lines[3]);
    }

    [Fact]
    public void A_missing_step_makes_it_not_proven()
    {
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Copy = null }));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Check = null }));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Photos = null }));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Check = new CheckOutcome(null, "it was cancelled.") { RunId = "run1", CopyJobId = "job1" } }));
        Assert.Contains("NOT proven", MoveReport.Lines(Good() with { Check = null })[0]);
    }

    [Fact]
    public void A_source_that_moved_or_was_never_fingerprinted_is_not_proven()
    {
        var changed = Good() with { Fingerprint = new SourceFingerprint("run1", "3:different") };
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(changed));
        Assert.Contains("copy again", Text(changed));

        var none = Good() with { Fingerprint = null };
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(none));
        Assert.Contains("not assumed unchanged", Text(none));

        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Check = Check(Matching(digest: null)) }));
        // A fingerprint made with other settings is just another digest: it does not match, so it blocks.
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Fingerprint = new SourceFingerprint("run1", "3:madewithothersettings") }));
    }

    [Fact]
    public void Parts_from_another_copy_never_make_a_proof()
    {
        // The check, the photo step and the fingerprint each name a run or job; every one must be this copy's.
        Assert.Contains("not tied to this copy", Text(Good() with { Check = Check(run: "run0") }));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Check = Check(job: "jobX") }));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Check = new CheckOutcome(Matching(), null) }));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Photos = Photos(run: "run0") }));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Photos = Photos(job: "jobX") }));
        var other = Good() with { Fingerprint = new SourceFingerprint("run0", "3:abc") };
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(other));
        Assert.Contains("another run", Text(other));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Copy = new CopyRunResult("run1", null, false, null, 3, false) }));
    }

    [Fact]
    public void The_portal_version_the_check_saw_must_be_known_and_the_one_after_the_copy()
    {
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { PortalVersionAfterCopy = 6 }));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { PortalVersionAfterCopy = null }));
        var unknown = RowComparison.Compare(new[] { new RowHashPair("a", H('1'), H('a')) }, new[] { new RowHashPair("a", H('1'), H('a')) }, false,
            new PortalVersions(null, null), new SourceMarkers("m", "m")) with { SourceDigest = "3:abc" };
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Check = Check(unknown) }));
    }

    [Fact]
    public void The_files_comparison_is_always_needed_ties_to_this_copy_and_must_match()
    {
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Files = null }));
        Assert.Contains("Uploading them is not a comparison", Text(Good() with { Files = null }));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Files = Files(matches: false) }));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Files = Files(source: 5, portal: 4) }));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Files = Files(source: 0, portal: 3) }));   // files sitting on the portal layer
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Files = Files(run: "run0") }));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Files = Files(job: "jobX") }));
        Assert.Equal(MoveVerdict.ProvenEqual, MoveReport.Verdict(Good() with { Files = Files(0, 0) }));
        Assert.Contains("0 in the source, 0 in GratisGIS", Text(Good() with { Files = Files(0, 0) }));
    }

    [Fact]
    public void Recorded_hashes_alone_never_prove_the_files_only_a_re_read_does()
    {
        var recorded = Good() with { Files = Files(reread: false) };
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(recorded));
        var text = Text(recorded);
        Assert.Contains("not confirmed by a re-read", text);
        Assert.Contains("their recorded hashes match; the re-read did not confirm the stored files", text);
        Assert.DoesNotContain("Kept Parcels", text);
        Assert.Contains("the stored files were re-read", Text(Good()));
        // A layer without files has nothing to re-read.
        Assert.Equal(MoveVerdict.ProvenEqual, MoveReport.Verdict(Good() with { Files = Files(0, 0, reread: false) }));
    }

    [Fact]
    public void A_portal_that_cannot_re_read_says_so_apart_from_a_re_read_that_did_not_confirm_and_both_block()
    {
        var old = FileComparer.Compare(Array.Empty<SourceAttachment>(), Array.Empty<LedgerEntry>(), new CopyIdentity("run1", "job1"), portalCannotReread: true);
        var one = new SourceAttachment("a", "A", 1, "x.jpg", 10, new string('1', 64));
        var withFile = FileComparer.Compare(new[] { one }, new[] { new LedgerEntry("p1", "a", "x.jpg", 10, new string('1', 64), "job1") }, new CopyIdentity("run1", "job1"), portalCannotReread: true);
        Assert.True(withFile.PortalCannotReread);
        var input = Good() with { Files = withFile };
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(input));
        var text = Text(input);
        Assert.Contains("This portal cannot re-read stored files yet. Update the portal", text);
        Assert.Contains("this portal cannot re-read stored files yet, so they were not re-read", text);
        Assert.DoesNotContain("not confirmed by a re-read", text);
        // A re-read that confirmed overrides the flag: it cannot be both.
        Assert.False(FileComparer.Compare(new[] { one }, new[] { new LedgerEntry("p1", "a", "x.jpg", 10, one.Sha256, "job1") }, new CopyIdentity("run1", "job1"), portalFilesReread: true, portalCannotReread: true).PortalCannotReread);
        Assert.False(old.PortalCannotReread && !old.Confirmed);   // nothing to re-read on an empty layer: confirmed either way
    }

    [Fact]
    public void A_file_comparison_cannot_be_made_or_changed_outside_the_comparer()
    {
        var c = typeof(FileComparison);
        Assert.Empty(c.GetConstructors(System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Instance));
        Assert.All(c.GetProperties(), p => Assert.True(p.SetMethod is null, p.Name + " must have no setter or init"));
    }

    [Fact]
    public void Differing_rows_a_portal_warning_photo_notes_and_waiting_personal_files_each_stop_a_proven_verdict()
    {
        var differ = RowComparison.Compare(new[] { new RowHashPair("a", H('1'), H('a')) }, new[] { new RowHashPair("a", H('2'), H('a')) }, false,
            new PortalVersions(7, 7), new SourceMarkers("m", "m")) with { SourceDigest = "3:abc" };
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Check = Check(differ) }));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Copy = new CopyRunResult("run1", "job1", false, "The copy is in, but the state was not saved.", 3, false) }));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Photos = Photos(notes: 1) }));
        var waiting = Good() with { Photos = Photos(orphans: 2) };
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(waiting));
        Assert.Contains("p0.jpg (key0)", Text(waiting));
    }

    [Fact]
    public void A_blank_portal_warning_counts_as_none_and_a_real_one_is_shown()
    {
        Assert.Equal(MoveVerdict.ProvenEqual, MoveReport.Verdict(Good() with { Copy = new CopyRunResult("run1", "job1", false, "  ", 3, false) }));
        Assert.Equal(MoveVerdict.ProvenEqual, MoveReport.Verdict(Good() with { Copy = new CopyRunResult("run1", "job1", false, "", 3, false) }));
        Assert.Contains("portal said: careful", Text(Good() with { Copy = new CopyRunResult("run1", "job1", false, " careful ", 3, false) }));
    }

    [Fact]
    public void A_layer_with_dates_needs_the_time_zone_choice_on_record_as_the_check_reports_it()
    {
        var dates = Good() with { Check = Check(Matching() with { HasDateFields = true }) };
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(dates));
        Assert.Contains("times without a zone were read is not recorded", Text(dates));
        var named = dates with { TimeZoneChoice = "Pacific Time" };
        Assert.Equal(MoveVerdict.ProvenEqual, MoveReport.Verdict(named));
        Assert.Contains("Times without a zone were read as: Pacific Time.", Text(named));
    }

    [Fact]
    public void A_check_that_did_not_say_its_fields_shapes_or_dates_is_not_proven()
    {
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Check = Check(Matching() with { CheckedFieldCount = null }) }));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Check = Check(Matching() with { HasShapes = null }) }));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Check = Check(Matching() with { HasDateFields = null }) }));
    }

    [Fact]
    public void A_repeat_and_a_resumed_run_are_written_into_the_report()
    {
        var text = Text(Good() with { Copy = new CopyRunResult("run1", "job1", true, null, 3, true) });
        Assert.Contains("repeat of an earlier copy", text);
        Assert.Contains("continued from where it had stopped", text);
    }

    [Fact]
    public void The_check_keeps_the_portal_version_and_digest_it_saw()
    {
        var m = Matching();
        Assert.Equal("3:abc", m.SourceDigest);
        Assert.Equal(7, m.PortalVersion);
        var changed = RowComparison.Compare(new[] { new RowHashPair("a", H('1'), H('a')) }, new[] { new RowHashPair("a", H('1'), H('a')) }, false,
            new PortalVersions(7, 8), new SourceMarkers("m", "m"));
        Assert.Null(changed.PortalVersion);
    }
}
