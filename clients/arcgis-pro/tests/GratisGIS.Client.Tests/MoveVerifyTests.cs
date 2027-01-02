// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class MoveVerifyTests
{
    private static string H(char c) => new string(c, 64);
    private static readonly MoveGate On = new(() => true);

    private static ComparisonReport Matching(bool differ = false, string digest = "3:abc", long version = 7)
    {
        var src = new[] { new RowHashPair("a", H('1'), H('a')), new RowHashPair("b", H('2'), H('b')), new RowHashPair("c", H('3'), H('c')) };
        var portal = differ ? new[] { src[0], src[1], new RowHashPair("c", H('9'), H('c')) } : src;
        return RowComparison.Compare(src, portal, false, new PortalVersions(version, version), new SourceMarkers("m", "m"), Array.Empty<string>())
            with { SourceDigest = digest, LeftOutFields = Array.Empty<string>(), CheckedFieldCount = 5, HasShapes = true, HasDateFields = false };
    }

    private static VerifyInputs Inputs() => new("Parcels", "item", "layer", new CopyRunResult("run1", "job1", false, null, 3, false),
        new PhotoResult(0, 0, Array.Empty<string>(), 0, 0, Array.Empty<LedgerEntry>()) { RunId = "run1", CopyJobId = "job1" },
        new SourceFingerprint("run1", "3:abc"), Array.Empty<AcceptedWarning>(), Array.Empty<string>(), null);

    private static Task<CheckOutcome> Check(ComparisonReport r) => Task.FromResult(new CheckOutcome(r, null) { RunId = "run1", CopyJobId = "job1" });
    private static Task<FileCheckOutcome> Files() => Task.FromResult(new FileCheckOutcome(new FileComparison(0, 0, true, "run1", "job1"), null));

    private sealed class Recorder { public MoveSummary? Got; public bool Throw; }

    private static Task<VerifyResult> Run(Recorder rec, ComparisonReport r, long? version = 7, MoveGate? gate = null) =>
        MoveVerify.RunAsync(gate ?? On, Inputs(), _ => Task.FromResult(version), _ => Check(r), _ => Files(),
            (s, _) => { rec.Got = s; return rec.Throw ? Task.FromException(new InvalidOperationException("no")) : Task.CompletedTask; });

    [Fact]
    public async Task A_proven_copy_is_recorded_with_the_rows_compared_and_no_differences()
    {
        var rec = new Recorder();
        var r = await Run(rec, Matching());
        Assert.Equal(MoveVerdict.ProvenEqual, r.Verdict);
        Assert.True(r.Recorded);
        Assert.Equal(new MoveSummary(3, 0, "2"), rec.Got);
    }

    [Fact]
    public async Task A_check_that_finds_a_difference_records_nothing()
    {
        var rec = new Recorder();
        var r = await Run(rec, Matching(differ: true));
        Assert.Equal(MoveVerdict.NotProven, r.Verdict);
        Assert.False(r.Recorded);
        Assert.Null(rec.Got);
    }

    [Fact]
    public async Task A_layer_version_that_moved_or_is_unknown_records_nothing()
    {
        var rec = new Recorder();
        Assert.False((await Run(rec, Matching(), version: 8)).Recorded);
        Assert.False((await Run(rec, Matching(), version: null)).Recorded);
        Assert.Null(rec.Got);
    }

    [Fact]
    public async Task A_source_that_changed_since_the_fingerprint_records_nothing()
    {
        var rec = new Recorder();
        Assert.False((await Run(rec, Matching(digest: "3:other"))).Recorded);
        Assert.Null(rec.Got);
    }

    [Fact]
    public async Task A_proven_copy_the_portal_would_not_record_is_not_verified_and_says_why()
    {
        var rec = new Recorder { Throw = true };
        var r = await Run(rec, Matching());
        Assert.Equal(MoveVerdict.ProvenEqual, r.Verdict);
        Assert.False(r.Recorded);
        Assert.Equal("no", r.RecordFailure);
    }

    [Fact]
    public async Task The_gate_off_stops_everything_before_anything_is_read()
    {
        var rec = new Recorder();
        await Assert.ThrowsAsync<MoveNotEnabledException>(() => Run(rec, Matching(), gate: new MoveGate()));
    }
}
