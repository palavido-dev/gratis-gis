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

    // ==== the portal re-reads the stored files ====

    private static string Stored(string id, string feature, string name, string hash, string result = "ok", string? actual = null, long size = 10) =>
        "{\"id\":\"" + id + "\",\"featureId\":\"" + feature + "\",\"fileName\":\"" + name + "\",\"recordedSizeBytes\":" + size + ",\"recordedSha256\":\"" + hash +
        "\",\"actualSizeBytes\":" + size + ",\"actualSha256\":" + (actual is null && result == "ok" ? "\"" + hash + "\"" : actual is null ? "null" : "\"" + actual + "\"") + ",\"result\":\"" + result + "\",\"readAt\":\"2026-12-25T13:00:00.000Z\"}";

    private static string Page(string files, string? next = null, bool complete = true, long? count = 1) =>
        "{\"files\":[" + files + "],\"nextCursor\":" + (next is null ? "null" : "\"" + next + "\"") + ",\"complete\":" + (complete ? "true" : "false") + ",\"fileCount\":" + (count is null ? "null" : count.ToString()) + "}";

    private static AttachmentApi ApiWithVerify(string ledger, Func<HttpRequestMessage, HttpResponseMessage> verify, out FakeHandler h)
    {
        var handler = new FakeHandler();
        handler.On(HttpMethod.Get, "/move-attachments", _ => FakeHandler.Json("{\"files\":[" + ledger + "],\"nextCursor\":null}"));
        handler.On(HttpMethod.Post, "/move-attachments/verify", verify);
        h = handler;
        var c = new PortalClient(new HttpClient(handler), "https://portal.test", T.Info, new ApiKeyCredential("k"));
        return new AttachmentApi(c, new NoPut());
    }

    private static Source OneSource()
    {
        var src = new Source();
        src.Lists.Enqueue(new[] { S("a", 1, "x.jpg", H('1')) });
        return src;
    }

    [Fact]
    public async Task Files_are_confirmed_only_when_the_portal_reread_them_and_the_answer_equals_the_ledger()
    {
        var api = ApiWithVerify(Entry("p1", "a", "x.jpg", H('1')), _ => FakeHandler.Json(Page(Stored("p1", "a", "x.jpg", H('1')))), out _);
        var outcome = await new FileCheck(api).RunAsync(OneSource(), "item-1", "main", Copy);
        Assert.True(outcome.Comparison!.Matches);
        Assert.True(outcome.Comparison.PortalFilesReread);
        Assert.True(outcome.Comparison.Confirmed);
    }

    [Fact]
    public async Task A_portal_without_the_route_is_not_re_read_and_is_not_an_error()
    {
        var api = ApiWithVerify(Entry("p1", "a", "x.jpg", H('1')), _ => FakeHandler.Json("{\"message\":\"Cannot POST\"}", System.Net.HttpStatusCode.NotFound), out _);
        var outcome = await new FileCheck(api).RunAsync(OneSource(), "item-1", "main", Copy);
        Assert.Null(outcome.DidNotFinish);
        Assert.True(outcome.Comparison!.Matches);
        Assert.False(outcome.Comparison.PortalFilesReread);
        Assert.False(outcome.Comparison.Confirmed);
        Assert.True(outcome.Comparison.PortalCannotReread);
    }

    [Fact]
    public async Task A_busy_portal_means_the_check_did_not_finish()
    {
        var api = ApiWithVerify(Entry("p1", "a", "x.jpg", H('1')), _ => FakeHandler.Json("{\"message\":\"busy\"}", System.Net.HttpStatusCode.ServiceUnavailable), out _);
        var outcome = await new FileCheck(api).RunAsync(OneSource(), "item-1", "main", Copy);
        Assert.Null(outcome.Comparison);
        Assert.Contains("busy", outcome.DidNotFinish);
    }

    [Fact]
    public async Task Pages_are_followed_to_the_end_and_the_count_has_to_equal_the_ledger()
    {
        var ledger = Entry("p1", "a", "x.jpg", H('1')) + "," + Entry("p2", "b", "y.jpg", H('2'));
        var src = new Source();
        src.Lists.Enqueue(new[] { S("a", 1, "x.jpg", H('1')), S("b", 2, "y.jpg", H('2')) });
        var api = ApiWithVerify(ledger, r => r.Content!.ReadAsStringAsync().Result.Contains("\"after\"")
            ? FakeHandler.Json(Page(Stored("p2", "b", "y.jpg", H('2')), count: 2))
            : FakeHandler.Json(Page(Stored("p1", "a", "x.jpg", H('1')), next: "p1", complete: false, count: null)), out var h);
        var outcome = await new FileCheck(api).RunAsync(src, "item-1", "main", Copy);
        Assert.True(outcome.Comparison!.Confirmed);
        Assert.Equal(2, h.Calls.Count(c => c.Url.EndsWith("/verify", StringComparison.Ordinal)));

        // The portal says it holds one file more than the ledger lists: not re-read.
        var more = ApiWithVerify(ledger, r => r.Content!.ReadAsStringAsync().Result.Contains("\"after\"")
            ? FakeHandler.Json(Page(Stored("p2", "b", "y.jpg", H('2')), count: 3))
            : FakeHandler.Json(Page(Stored("p1", "a", "x.jpg", H('1')), next: "p1", complete: false, count: null)), out _);
        var o2 = await new FileCheck(more).RunAsync(src, "item-1", "main", Copy);
        Assert.False(o2.Comparison!.PortalFilesReread);
    }

    [Theory]
    [InlineData(false, 1)]    // the portal did not say the list is complete
    [InlineData(true, 2)]     // the portal's count is not the ledger's
    [InlineData(true, null)]  // no count
    public async Task A_last_page_that_is_not_complete_or_has_another_count_is_not_a_re_read(bool complete, int? count)
    {
        var api = ApiWithVerify(Entry("p1", "a", "x.jpg", H('1')), _ => FakeHandler.Json(Page(Stored("p1", "a", "x.jpg", H('1')), complete: complete, count: count)), out _);
        var outcome = await new FileCheck(api).RunAsync(OneSource(), "item-1", "main", Copy);
        Assert.False(outcome.Comparison!.PortalFilesReread);
        Assert.False(outcome.Comparison.Confirmed);
    }

    [Fact]
    public async Task An_answer_that_is_not_for_the_files_on_the_ledger_is_not_a_re_read()
    {
        var ledger = Entry("p1", "a", "x.jpg", H('1'));
        // another file id, another recorded hash, another recorded size, another record, a missing file, a file twice
        foreach (var answer in new[]
        {
            Stored("p9", "a", "x.jpg", H('1')),
            Stored("p1", "a", "x.jpg", H('2')),
            Stored("p1", "a", "x.jpg", H('1'), size: 11),
            Stored("p1", "b", "x.jpg", H('1')),
            "",
            Stored("p1", "a", "x.jpg", H('1')) + "," + Stored("p1", "a", "x.jpg", H('1')),
            Stored("p1", "a", "x.jpg", H('1'), actual: H('3')),
        })
        {
            var api = ApiWithVerify(ledger, _ => FakeHandler.Json(Page(answer)), out _);
            var outcome = await new FileCheck(api).RunAsync(OneSource(), "item-1", "main", Copy);
            Assert.False(outcome.Comparison!.PortalFilesReread);
            Assert.False(outcome.Comparison.Confirmed);
        }
    }

    [Theory]
    [InlineData("missing")]
    [InlineData("mismatch")]
    [InlineData("size-differs")]
    public async Task A_stored_file_found_lost_or_damaged_is_a_difference(string result)
    {
        var api = ApiWithVerify(Entry("p1", "a", "x.jpg", H('1')), _ => FakeHandler.Json(Page(Stored("p1", "a", "x.jpg", H('1'), result: result, actual: result == "mismatch" ? H('2') : null))), out _);
        var outcome = await new FileCheck(api).RunAsync(OneSource(), "item-1", "main", Copy);
        Assert.False(outcome.Comparison!.Matches);
        Assert.False(outcome.Comparison.PortalFilesReread);
        Assert.Contains(outcome.Comparison.Differences, d => d.Contains("x.jpg"));
    }

    [Theory]
    [InlineData("unreadable")]
    [InlineData("too-big")]
    [InlineData("no-recorded-hash")]
    [InlineData("something-new")]
    public async Task A_file_the_portal_could_not_check_is_not_a_re_read_and_not_a_match_of_stored_bytes(string result)
    {
        var api = ApiWithVerify(Entry("p1", "a", "x.jpg", H('1')), _ => FakeHandler.Json(Page(Stored("p1", "a", "x.jpg", H('1'), result: result))), out _);
        var outcome = await new FileCheck(api).RunAsync(OneSource(), "item-1", "main", Copy);
        Assert.False(outcome.Comparison!.PortalFilesReread);
        Assert.False(outcome.Comparison.Confirmed);
    }

    [Fact]
    public async Task A_cursor_that_does_not_move_is_not_a_re_read()
    {
        var api = ApiWithVerify(Entry("p1", "a", "x.jpg", H('1')), _ => FakeHandler.Json(Page(Stored("p1", "a", "x.jpg", H('1')), next: "same", complete: false, count: null)), out var h);
        var outcome = await new FileCheck(api).RunAsync(OneSource(), "item-1", "main", Copy);
        Assert.False(outcome.Comparison!.PortalFilesReread);
        Assert.False(outcome.Comparison.PortalCannotReread);   // it can re-read, it just did not confirm
        Assert.True(h.Calls.Count(c => c.Url.EndsWith("/verify", StringComparison.Ordinal)) <= 3);
    }

    [Fact]
    public async Task A_layer_with_no_files_on_either_side_is_confirmed_by_an_empty_complete_answer()
    {
        var api = ApiWithVerify("", _ => FakeHandler.Json(Page("", count: 0)), out _);
        var src = new Source();
        src.Lists.Enqueue(Array.Empty<SourceAttachment>());
        var outcome = await new FileCheck(api).RunAsync(src, "item-1", "main", Copy);
        Assert.True(outcome.Comparison!.PortalFilesReread);
        Assert.True(outcome.Comparison.Confirmed);
    }

    [Fact]
    public async Task The_stored_files_are_read_between_the_two_ledger_reads()
    {
        var api = ApiWithVerify(Entry("p1", "a", "x.jpg", H('1')), _ => FakeHandler.Json(Page(Stored("p1", "a", "x.jpg", H('1')))), out var h);
        await new FileCheck(api).RunAsync(OneSource(), "item-1", "main", Copy);
        var order = h.Calls.Select(c => c.Method == HttpMethod.Post ? "V" : "L").ToList();
        Assert.Equal(new[] { "L", "V", "L" }, order);
    }
}
