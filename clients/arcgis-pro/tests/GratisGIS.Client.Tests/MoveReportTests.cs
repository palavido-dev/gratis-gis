// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class MoveReportTests
{
    private static string H(char c) => new string(c, 64);

    private static ComparisonReport Matching(string? digest = "3:abc", params string[] ignored)
    {
        var rows = new[] { new RowHashPair("a", H('1'), H('a')), new RowHashPair("b", H('2'), H('b')), new RowHashPair("c", H('3'), H('c')) };
        return RowComparison.Compare(rows, rows, false, new PortalVersions(1, 1), new SourceMarkers("m", "m"), ignored) with { SourceDigest = digest };
    }

    private static PhotoResult Photos(int notes = 0, int orphans = 0) => new(4, 1, Enumerable.Range(0, notes).Select(n => $"note {n}").ToList(), 0, 0,
        Enumerable.Range(0, orphans).Select(n => new LedgerEntry("f" + n, "key" + n, $"p{n}.jpg", 10, null, null)).ToList());

    private static MoveReportInput Good() => new("Parcels", new CopyRunResult("r", "j", false, null, 3, false), Photos(),
        new CheckOutcome(Matching(), null), "3:abc", new[] { "Shapes are stored in WGS 84" }, new[] { "Units" });

    [Fact]
    public void Everything_in_place_is_proven_equal_and_the_text_says_what_was_changed()
    {
        var i = Good() with { Check = new CheckOutcome(Matching("3:abc", "2 text value(s) were empty or only spaces."), null) };
        Assert.Equal(MoveVerdict.ProvenEqual, MoveReport.Verdict(i));
        var text = string.Join("\n", MoveReport.Lines(i));
        Assert.Contains("proven equal", text);
        Assert.Contains("2 text value(s) were empty or only spaces.", text);
        Assert.Contains("1 whole number field(s) are stored as numbers: Units.", text);
        Assert.Contains("Shapes are stored in WGS 84", text);
        Assert.Contains("4 uploaded, 1 already there", text);
        Assert.Contains("looked the same when it was copied", text);
        Assert.Contains("Not part of this check", text);
    }

    [Fact]
    public void A_missing_step_makes_it_not_proven()
    {
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Copy = null }));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Check = null }));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Photos = null }));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Check = new CheckOutcome(null, "it was cancelled.") }));
        Assert.Contains("NOT proven", MoveReport.Lines(Good() with { Check = null })[0]);
    }

    [Fact]
    public void A_source_that_moved_or_was_never_fingerprinted_is_not_proven()
    {
        var changed = Good() with { CopyMarker = "3:different" };
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(changed));
        Assert.Contains("copy again", string.Join("\n", MoveReport.Lines(changed)));

        var noMarker = Good() with { CopyMarker = null };
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(noMarker));
        Assert.Contains("not assumed unchanged", string.Join("\n", MoveReport.Lines(noMarker)));

        var noDigest = Good() with { Check = new CheckOutcome(Matching(digest: null), null) };
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(noDigest));
    }

    [Fact]
    public void Differing_rows_a_portal_warning_photo_notes_and_waiting_personal_files_each_stop_a_proven_verdict()
    {
        var src = new[] { new RowHashPair("a", H('1'), H('a')) };
        var por = new[] { new RowHashPair("a", H('2'), H('a')) };
        var differ = RowComparison.Compare(src, por, false, new PortalVersions(1, 1), new SourceMarkers("m", "m")) with { SourceDigest = "3:abc" };
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Check = new CheckOutcome(differ, null) }));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Copy = new CopyRunResult("r", "j", false, "The copy is in, but the state was not saved.", 3, false) }));
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(Good() with { Photos = Photos(notes: 1) }));
        var waiting = Good() with { Photos = Photos(orphans: 2) };
        Assert.Equal(MoveVerdict.NotProven, MoveReport.Verdict(waiting));
        var text = string.Join("\n", MoveReport.Lines(waiting));
        Assert.Contains("p0.jpg (key0)", text);
        Assert.Contains("were left in place", text);
    }

    [Fact]
    public void The_check_stores_the_digest_of_the_source_it_read()
    {
        Assert.Equal("3:abc", Matching().SourceDigest);
    }

    [Fact]
    public void A_zone_choice_and_a_repeat_are_written_into_the_report()
    {
        var i = Good() with { TimeZoneChoice = "Pacific Time", Copy = new CopyRunResult("r", "j", true, null, 3, true) };
        var text = string.Join("\n", MoveReport.Lines(i));
        Assert.Contains("Pacific Time", text);
        Assert.Contains("repeat of an earlier copy", text);
        Assert.Contains("continued from where it had stopped", text);
    }
}
