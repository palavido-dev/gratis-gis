// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client;
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class FileCheckTests
{
    private static readonly CopyIdentity Copy = new("run1", "job1");
    private static string H(char c) => new string(c, 64);

    private static SourceAttachment S(string key, long id, string name, string? hash, long size = 10) => new(key, key.ToUpperInvariant(), id, name, size, hash);
    private static LedgerEntry P(string id, string key, string name, string? hash, string? job = "job1", long size = 10) => new(id, key, name, size, hash, job);

    [Fact]
    public void The_same_files_on_the_same_records_match_whatever_they_are_called_and_whatever_the_order()
    {
        var r = FileComparer.Compare(
            new[] { S("a", 1, "x.jpg", H('1')), S("a", 2, "y.jpg", H('2')), S("b", 3, "z.jpg", H('3')) },
            new[] { P("p3", "b", "renamed.jpg", H('3')), P("p2", "a", "y (2).jpg", H('2')), P("p1", "a", "x.jpg", H('1')) }, Copy);
        Assert.True(r.Matches);
        Assert.Equal(3, r.SourceFiles);
        Assert.Equal(3, r.PortalFiles);
        Assert.Empty(r.Differences);
        Assert.Equal("run1", r.RunId);
        Assert.Equal("job1", r.CopyJobId);
    }

    [Fact]
    public void Record_keys_are_matched_the_way_rows_are()
    {
        var r = FileComparer.Compare(new[] { S("{ABC-1}", 1, "x.jpg", H('1')) }, new[] { P("p1", "abc-1", "x.jpg", H('1')) }, Copy);
        Assert.True(r.Matches);
        Assert.Empty(r.Differences);
    }

    [Fact]
    public void Recorded_hashes_are_not_confirmed_unless_the_stored_files_were_re_read()
    {
        var src = new[] { S("a", 1, "x.jpg", H('1')) };
        var por = new[] { P("p1", "a", "x.jpg", H('1')) };
        var recorded = FileComparer.Compare(src, por, Copy);
        Assert.True(recorded.Matches);
        Assert.False(recorded.PortalFilesReread);
        Assert.False(recorded.Confirmed);
        var reread = FileComparer.Compare(src, por, Copy, portalFilesReread: true);
        Assert.True(reread.Confirmed);
        var none = FileComparer.Compare(Array.Empty<SourceAttachment>(), Array.Empty<LedgerEntry>(), Copy);
        Assert.True(none.Confirmed);
        var differ = FileComparer.Compare(src, Array.Empty<LedgerEntry>(), Copy, portalFilesReread: true);
        Assert.False(differ.Confirmed);
    }

    [Fact]
    public void A_layer_with_no_files_on_either_side_is_zero_and_zero_and_matches()
    {
        var r = FileComparer.Compare(Array.Empty<SourceAttachment>(), Array.Empty<LedgerEntry>(), Copy);
        Assert.True(r.Matches);
        Assert.Equal(0, r.SourceFiles);
        Assert.Equal(0, r.PortalFiles);
    }

    [Fact]
    public void A_file_missing_replaced_or_extra_is_a_difference_naming_the_record()
    {
        var missing = FileComparer.Compare(new[] { S("a", 1, "x.jpg", H('1')) }, Array.Empty<LedgerEntry>(), Copy);
        Assert.False(missing.Matches);
        Assert.Contains("Record A: a file of the source (x.jpg) is missing in GratisGIS.", missing.Differences);

        var replaced = FileComparer.Compare(new[] { S("a", 1, "x.jpg", H('1')) }, new[] { P("p1", "a", "x.jpg", H('9')) }, Copy);
        Assert.False(replaced.Matches);
        Assert.Equal(2, replaced.Differences.Count);   // one missing, one extra

        var extra = FileComparer.Compare(Array.Empty<SourceAttachment>(), new[] { P("p1", "a", "x.jpg", H('1'), job: null) }, Copy);
        Assert.False(extra.Matches);
        Assert.Equal(0, extra.SourceFiles);
        Assert.Equal(1, extra.PortalFiles);
        Assert.Contains("not in the source", extra.Differences.Single());
    }

    [Fact]
    public void The_same_hash_twice_on_one_record_has_to_be_there_twice()
    {
        var one = FileComparer.Compare(new[] { S("a", 1, "x.jpg", H('1')), S("a", 2, "x (2).jpg", H('1')) }, new[] { P("p1", "a", "x.jpg", H('1')) }, Copy);
        Assert.False(one.Matches);
        Assert.Contains("a file of the source", one.Differences.Single());
        var two = FileComparer.Compare(new[] { S("a", 1, "x.jpg", H('1')), S("a", 2, "x (2).jpg", H('1')) },
            new[] { P("p1", "a", "x.jpg", H('1')), P("p2", "a", "x (2).jpg", H('1')) }, Copy);
        Assert.True(two.Matches);
    }

    [Fact]
    public void The_same_file_on_another_record_is_not_the_same_file()
    {
        var r = FileComparer.Compare(new[] { S("a", 1, "x.jpg", H('1')) }, new[] { P("p1", "b", "x.jpg", H('1')) }, Copy);
        Assert.False(r.Matches);
        Assert.Equal(2, r.Differences.Count);
    }

    [Fact]
    public void A_missing_hash_on_either_side_means_cannot_compare_never_same()
    {
        var src = FileComparer.Compare(new[] { S("a", 1, "x.jpg", null) }, new[] { P("p1", "a", "x.jpg", H('1')) }, Copy);
        Assert.False(src.Matches);
        Assert.Contains(src.Differences, d => d.Contains("no content check"));
        var por = FileComparer.Compare(new[] { S("a", 1, "big.tif", H('1')) }, new[] { P("p1", "a", "big.tif", null) }, Copy);
        Assert.False(por.Matches);
        Assert.Contains(por.Differences, d => d.Contains("over the size the portal hashes"));
        var both = FileComparer.Compare(new[] { S("a", 1, "x.jpg", " ") }, new[] { P("p1", "a", "x.jpg", "") }, Copy);
        Assert.False(both.Matches);
    }

    [Fact]
    public void Hash_case_does_not_matter_and_only_ten_differences_are_listed()
    {
        Assert.True(FileComparer.Compare(new[] { S("a", 1, "x.jpg", H('a')) }, new[] { P("p1", "a", "x.jpg", H('A')) }, Copy).Matches);
        var many = Enumerable.Range(0, 14).Select(n => S("k" + n, n, "f.jpg", H((char)('a' + n % 6)))).ToList();
        var r = FileComparer.Compare(many, Array.Empty<LedgerEntry>(), Copy);
        Assert.Equal(11, r.Differences.Count);
        Assert.Equal("And 4 more differences.", r.Differences[^1]);
    }

    private sealed class Source : IAttachmentSource
    {
        public readonly Queue<IReadOnlyList<SourceAttachment>> Lists = new();
        public Exception? Fail;
        public Task<IReadOnlyList<SourceAttachment>> ListAsync(CancellationToken ct)
        {
            if (Fail is not null) throw Fail;
            var l = Lists.Count > 1 ? Lists.Dequeue() : Lists.Peek();
            return Task.FromResult(l);
        }
        public Task<byte[]> ReadAsync(SourceAttachment file, CancellationToken ct) => throw new NotSupportedException();
        public Task<IReadOnlySet<string>> LiveFeatureKeysAsync(CancellationToken ct) => throw new NotSupportedException();
    }

    private static AttachmentApi Api(string filesJson, string? secondRead = null)
    {
        var h = new FakeHandler();
        var reads = 0;
        h.On(HttpMethod.Get, "/move-attachments", _ => FakeHandler.Json("{\"files\":[" + (reads++ > 0 && secondRead is not null ? secondRead : filesJson) + "],\"nextCursor\":null}"));
        var c = new PortalClient(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k"));
        return new AttachmentApi(c, new NoPut());
    }

    private sealed class NoPut : IPartPutter
    {
        public Task PutAsync(string url, ReadOnlyMemory<byte> body, CancellationToken ct) => throw new NotSupportedException();
    }

    private static string Entry(string id, string feature, string name, string hash) =>
        "{\"id\":\"" + id + "\",\"featureId\":\"" + feature + "\",\"fileName\":\"" + name + "\",\"sizeBytes\":10,\"sha256\":\"" + hash + "\",\"copyJobId\":\"job1\"}";

    [Fact]
    public async Task The_check_lists_the_source_before_and_after_the_portal_and_compares_when_they_agree()
    {
        var src = new Source();
        src.Lists.Enqueue(new[] { S("a", 1, "x.jpg", H('1')) });
        var outcome = await new FileCheck(Api(Entry("p1", "a", "x.jpg", H('1')))).RunAsync(src, "item-1", "main", Copy);
        Assert.Null(outcome.DidNotFinish);
        Assert.True(outcome.Comparison!.Matches);
        Assert.False(outcome.Comparison.Confirmed);   // the ledger is what was recorded at upload; nothing re-read the stored files
        Assert.Equal("run1", outcome.Comparison.RunId);
    }

    [Fact]
    public async Task A_file_added_to_the_source_while_comparing_means_the_check_did_not_finish()
    {
        var src = new Source();
        src.Lists.Enqueue(new[] { S("a", 1, "x.jpg", H('1')) });
        src.Lists.Enqueue(new[] { S("a", 1, "x.jpg", H('1')), S("a", 2, "new.jpg", H('2')) });
        var outcome = await new FileCheck(Api(Entry("p1", "a", "x.jpg", H('1')))).RunAsync(src, "item-1", "main", Copy);
        Assert.Null(outcome.Comparison);
        Assert.Contains("changed while they were being compared", outcome.DidNotFinish);
    }

    [Fact]
    public async Task A_file_replaced_in_the_source_while_comparing_is_seen_by_its_new_hash()
    {
        var src = new Source();
        src.Lists.Enqueue(new[] { S("a", 1, "x.jpg", H('1')) });
        src.Lists.Enqueue(new[] { S("a", 1, "x.jpg", H('2')) });
        var outcome = await new FileCheck(Api(Entry("p1", "a", "x.jpg", H('1')))).RunAsync(src, "item-1", "main", Copy);
        Assert.Null(outcome.Comparison);
    }

    [Fact]
    public async Task A_portal_file_added_or_replaced_while_comparing_means_the_check_did_not_finish()
    {
        var src = new Source();
        src.Lists.Enqueue(new[] { S("a", 1, "x.jpg", H('1')) });
        var added = await new FileCheck(Api(Entry("p1", "a", "x.jpg", H('1')), Entry("p1", "a", "x.jpg", H('1')) + "," + Entry("p2", "a", "y.jpg", H('2')))).RunAsync(src, "item-1", "main", Copy);
        Assert.Null(added.Comparison);
        Assert.Contains("in GratisGIS changed while they were being compared", added.DidNotFinish);
        var replaced = await new FileCheck(Api(Entry("p1", "a", "x.jpg", H('1')), Entry("p1", "a", "x.jpg", H('9')))).RunAsync(src, "item-1", "main", Copy);
        Assert.Null(replaced.Comparison);
    }

    [Fact]
    public async Task An_error_or_a_cancel_gives_a_reason_and_no_comparison()
    {
        var failing = new Source { Fail = new PortalException("The source could not be read.") };
        var o1 = await new FileCheck(Api("")).RunAsync(failing, "item-1", "main", Copy);
        Assert.Null(o1.Comparison);
        Assert.Contains("could not be read", o1.DidNotFinish);
        var cancelled = new Source { Fail = new OperationCanceledException() };
        var o2 = await new FileCheck(Api("")).RunAsync(cancelled, "item-1", "main", Copy);
        Assert.Null(o2.Comparison);
        Assert.Equal("it was cancelled.", o2.DidNotFinish);
    }

    [Fact]
    public void The_report_names_the_differences_and_a_file_check_that_did_not_finish()
    {
        var diff = FileComparer.Compare(new[] { S("a", 1, "x.jpg", H('1')) }, Array.Empty<LedgerEntry>(), Copy);
        var rows = new[] { new RowHashPair("a", H('1'), H('a')) };
        var rep = RowComparison.Compare(rows, rows, false, new PortalVersions(7, 7), new SourceMarkers("m", "m"))
            with { SourceDigest = "3:abc", CheckedFieldCount = 5, HasShapes = true, HasDateFields = false };
        var i = new MoveReportInput("Parcels", new CopyRunResult("run1", "job1", false, null, 1, false), null,
            new CheckOutcome(rep, null) { RunId = "run1", CopyJobId = "job1" }, new SourceFingerprint("run1", "3:abc"), Array.Empty<AcceptedWarning>(), Array.Empty<string>(),
            diff, 7);
        var text = string.Join("\n", MoveReport.Lines(i));
        Assert.Contains("Record A: a file of the source (x.jpg) is missing in GratisGIS.", text);
        Assert.Contains("they do NOT match", text);
        var unfinished = string.Join("\n", MoveReport.Lines(i with { Files = null, FilesDidNotFinish = "it was cancelled." }));
        Assert.Contains("The file check did not finish: it was cancelled.", unfinished);
    }
}
