// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Net;
using System.Text.Json;
using GratisGIS.Client.Move;
using GratisGIS.Client.Publish;
using Xunit;

namespace GratisGIS.Client.Tests;

public class MoveApiTests
{
    private static PortalClient Client(FakeHandler h) => new(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k"));
    private const string Item = "10000000-0000-4000-8000-000000000001";

    [Fact]
    public async Task Reads_the_state_run_id_and_history()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/move-state", """
            {"moveState":{"state":"copied","runId":"r1","history":[{"state":"copying","from":"none","at":"2026-12-25T01:00:00Z","by":"u","byName":"matt","note":"x"},{"state":"copied","from":"copying","at":"2026-12-25T02:00:00Z","by":"u"}]},
             "incomplete":false,"next":["copying","verified","abandoned"]}
            """);
        var a = await new MoveApi(Client(h)).GetAsync(Item, "main");
        Assert.Equal(MoveState.Copied, a.State);
        Assert.Equal("r1", a.RunId);
        Assert.False(a.Incomplete);
        Assert.Equal(new[] { MoveState.Copying, MoveState.Verified, MoveState.Abandoned }, a.Next);
        Assert.Equal(2, a.History.Count);
        Assert.Equal("matt", a.History[0].ByName);
    }

    [Fact]
    public async Task A_layer_nobody_moved_has_no_state()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/move-state", """{"moveState":null,"incomplete":false,"next":["copying"]}""");
        var a = await new MoveApi(Client(h)).GetAsync(Item, "main");
        Assert.Null(a.State);
        Assert.Equal(new[] { MoveState.Copying }, a.Next);
    }

    [Fact]
    public async Task A_step_names_where_the_layer_was_and_the_run()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "/move-state", """{"moveState":{"state":"verified","runId":"r1","history":[]},"incomplete":false,"next":[]}""");
        var summary = new MoveSummary(1200, 0, "2");
        await new MoveApi(Client(h)).StepAsync(Item, "main", MoveState.Verified, MoveState.Copied, runId: "r1", summary: summary);
        var body = JsonDocument.Parse(h.Calls.Single().Body).RootElement;
        Assert.Equal("verified", body.GetProperty("state").GetString());
        Assert.Equal("copied", body.GetProperty("from").GetString());
        Assert.Equal("r1", body.GetProperty("runId").GetString());
        Assert.Equal(1200, body.GetProperty("summary").GetProperty("rowsCompared").GetInt32());
        Assert.False(body.TryGetProperty("takeOver", out _));
    }

    [Fact]
    public async Task The_first_step_says_none_and_a_long_note_is_cut_to_what_the_portal_takes()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "/move-state", """{"moveState":{"state":"copying","runId":"r9","history":[]},"incomplete":true,"next":[]}""");
        var a = await new MoveApi(Client(h)).StepAsync(Item, "main", MoveState.Copying, null, runId: "r9", note: new string('x', 900));
        var body = JsonDocument.Parse(h.Calls.Single().Body).RootElement;
        Assert.Equal("none", body.GetProperty("from").GetString());
        Assert.Equal(500, body.GetProperty("note").GetString()!.Length);
        Assert.Equal("r9", a.RunId);
        Assert.True(a.Incomplete);
    }

    [Fact]
    public async Task A_409_is_a_conflict_in_the_portals_own_words()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "/move-state", """{"message":"Another copy of this layer is running."}""", HttpStatusCode.Conflict);
        var ex = await Assert.ThrowsAsync<MoveConflictException>(() => new MoveApi(Client(h)).StepAsync(Item, "main", MoveState.Copying, null, "r9"));
        Assert.Equal("Another copy of this layer is running.", ex.Message);
    }

    [Fact]
    public async Task Another_refusal_stays_a_portal_error()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "/move-state", """{"message":"no"}""", HttpStatusCode.Forbidden);
        await Assert.ThrowsAsync<PortalException>(() => new MoveApi(Client(h)).StepAsync(Item, "main", MoveState.Copying, null, "r9"));
    }

    [Fact]
    public async Task A_copying_step_without_a_run_id_is_refused_before_anything_is_sent()
    {
        var h = new FakeHandler();
        await Assert.ThrowsAsync<ArgumentException>(() => new MoveApi(Client(h)).StepAsync(Item, "main", MoveState.Copying, null));
        Assert.Empty(h.Calls);
    }

    [Fact]
    public async Task A_run_starts_with_the_add_ins_own_id_and_keeps_it()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "/move-state", req =>
        {
            var id = JsonDocument.Parse(req.Content!.ReadAsStringAsync().Result).RootElement.GetProperty("runId").GetString();
            return FakeHandler.Json($$"""{"moveState":{"state":"copying","runId":"{{id}}","history":[]},"incomplete":true,"next":[]}""");
        });
        var (a, run) = await new MoveApi(Client(h)).StartRunAsync(Item, "main", null);
        Assert.Equal(run, a.RunId);
        Assert.True(Guid.TryParse(run, out _));
    }

    [Fact]
    public async Task Someone_elses_run_is_never_carried_on_with_and_the_message_names_who_and_when()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "/move-state",
            """{"moveState":{"state":"copying","runId":"theirs","history":[{"state":"copying","at":"2026-12-24T10:00:00Z","byName":"sam"}]},"incomplete":true,"next":[]}""");
        var ex = await Assert.ThrowsAsync<MoveForeignRunException>(() => new MoveApi(Client(h)).StartRunAsync(Item, "main", null));
        Assert.Contains("sam", ex.Message);
        Assert.Contains("2026-12-24T10:00:00Z", ex.Message);
    }

    [Fact]
    public async Task An_older_portal_that_does_not_know_the_run_id_is_called_too_old()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "/move-state", """{"message":["property runId should not exist"]}""", HttpStatusCode.BadRequest);
        var ex = await Assert.ThrowsAsync<PortalTooOldException>(() => new MoveApi(Client(h)).StartRunAsync(Item, "main", null));
        Assert.Equal("This portal is too old for moving layers.", ex.Message);
    }

    [Fact]
    public async Task A_step_whose_answer_was_lost_counts_as_done_when_the_layer_is_already_there_in_this_run()
    {
        var h = new FakeHandler()
            .On(HttpMethod.Post, "/move-state", """{"message":"down"}""", System.Net.HttpStatusCode.BadGateway)
            .On(HttpMethod.Get, "/move-state", """{"moveState":{"state":"verified","runId":"r1","history":[]},"incomplete":false,"next":[]}""");
        var a = await new MoveApi(Client(h)).StepAsync(Item, "main", MoveState.Verified, MoveState.Copied, runId: "r1");
        Assert.Equal(MoveState.Verified, a.State);
    }

    [Fact]
    public async Task A_conflict_is_still_a_conflict_when_the_layer_is_at_the_target_in_another_run()
    {
        var h = new FakeHandler()
            .On(HttpMethod.Post, "/move-state", """{"message":"Not where you think."}""", System.Net.HttpStatusCode.Conflict)
            .On(HttpMethod.Get, "/move-state", """{"moveState":{"state":"verified","runId":"other","history":[]},"incomplete":false,"next":[]}""");
        await Assert.ThrowsAsync<MoveConflictException>(() => new MoveApi(Client(h)).StepAsync(Item, "main", MoveState.Verified, MoveState.Copied, runId: "r1"));
    }

    [Fact]
    public async Task A_release_whose_answer_was_lost_counts_as_done_when_no_move_is_left()
    {
        var h = new FakeHandler()
            .On(HttpMethod.Post, "/release", """{"message":"down"}""", System.Net.HttpStatusCode.ServiceUnavailable)
            .On(HttpMethod.Get, "/move-state", """{"moveState":null,"incomplete":false,"next":["copying"]}""");
        var a = await new MoveApi(Client(h)).ReleaseAsync(Item, "main");
        Assert.Null(a.State);
    }

    [Fact]
    public async Task Release_confirms_and_a_409_is_a_conflict()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "/move-state/release", """{"message":"Only an abandoned copy can be released."}""", HttpStatusCode.Conflict);
        await Assert.ThrowsAsync<MoveConflictException>(() => new MoveApi(Client(h)).ReleaseAsync(Item, "main"));
        Assert.Contains("\"confirm\":true", h.Calls.First().Body);
    }

    [Fact]
    public async Task Facts_read_the_copy_point_and_the_repeat_flag_of_the_named_layer()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/items/" + Item, """
            {"id":"x","data":{"version":3,"layers":[
              {"id":"other","copyPoint":{"syncVersion":9,"attachmentEdits":0}},
              {"id":"main","copyPoint":{"syncVersion":4,"copiedAt":"2026-12-25T02:00:00Z","attachmentEdits":2,"copyJobId":"j1"},
               "moveRepeat":{"allowed":false,"reason":"A phone has read this layer."},"moveState":{"state":"copied","runId":"r1","history":[]}}]}}
            """);
        var f = (await new MoveApi(Client(h)).FactsAsync(Item, "main"))!;
        Assert.Equal(4, f.CopyPoint!.SyncVersion);
        Assert.Equal(2, f.CopyPoint.AttachmentEdits);
        Assert.Equal("j1", f.CopyPoint.CopyJobId);
        Assert.False(f.RepeatAllowed);
        Assert.Equal("A phone has read this layer.", f.RepeatReason);
        Assert.Equal(MoveState.Copied, f.State);
    }

    [Fact]
    public async Task A_missing_flag_means_a_repeat_is_not_allowed_and_a_missing_layer_is_null()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/items/" + Item, """{"data":{"layers":[{"id":"main"}]}}""");
        var f = (await new MoveApi(Client(h)).FactsAsync(Item, "main"))!;
        Assert.False(f.RepeatAllowed);
        Assert.Null(f.CopyPoint);
        Assert.Null(await new MoveApi(Client(h)).FactsAsync(Item, "nope"));
    }
}

public class ResumableUploadTests : IDisposable
{
    private readonly string _dir = Directory.CreateTempSubdirectory("gg-upload-").FullName;
    public void Dispose() { try { Directory.Delete(_dir, true); } catch { } }

    private static string Key(string path)
    {
        var i = new FileInfo(path);
        return $"https://portal.test|{i.FullName}|{i.Length}|{i.LastWriteTimeUtc.Ticks}|{ResumableUploader.Sha256Async(path).Result}";
    }

    private string File10() { var p = Path.Combine(_dir, "layer.gdb.zip"); File.WriteAllBytes(p, Enumerable.Range(0, 10).Select(i => (byte)i).ToArray()); return p; }

    private sealed class Putter : IPartPutter
    {
        public readonly List<(string Url, byte[] Body)> Puts = new();
        public Func<string, int, Exception?>? Fail;
        private readonly Dictionary<string, int> _tries = new();
        public Task PutAsync(string url, ReadOnlyMemory<byte> body, CancellationToken ct)
        {
            lock (this)
            {
                _tries[url] = _tries.GetValueOrDefault(url) + 1;
                if (Fail?.Invoke(url, _tries[url]) is { } e) throw e;
                Puts.Add((url, body.ToArray()));
            }
            return Task.CompletedTask;
        }
    }

    private static FakeHandler Portal(int partCount, string handle = "h1", string status = "", bool signReturnsFreshUrl = false)
    {
        var signs = 0;
        var h = new FakeHandler()
            .On(HttpMethod.Post, "/ingest/upload/start", $$"""{"handle":"{{handle}}","sizeBytes":10,"partSize":4,"partCount":{{partCount}},"expiresAt":"x"}""")
            .On(HttpMethod.Post, "/ingest/upload/sign", req =>
            {
                var doc = JsonDocument.Parse(req.Content!.ReadAsStringAsync().Result).RootElement;
                var n = Interlocked.Increment(ref signs);
                var parts = doc.GetProperty("partNumbers").EnumerateArray().Select(p => $"{{\"partNumber\":{p.GetInt32()},\"url\":\"https://store.test/p{p.GetInt32()}-{(signReturnsFreshUrl ? n : 0)}\"}}");
                return FakeHandler.Json("{\"parts\":[" + string.Join(",", parts) + "]}");
            })
            .On(HttpMethod.Post, "/ingest/upload/complete", """{"stagingId":"s1","layers":[{"name":"parcels","geometryType":"Polygon","featureCount":3,"fields":[{"name":"A","type":"string"}]}]}""")
            .On(HttpMethod.Post, "/ingest/upload/abort", """{"aborted":true}""");
        if (status.Length > 0) h.On(HttpMethod.Post, "/ingest/upload/status", status);
        return h;
    }

    private static PortalClient C(FakeHandler h) => new(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k"));
    private static Task NoWait(TimeSpan d, CancellationToken ct) => Task.CompletedTask;

    [Fact]
    public async Task Sends_every_part_with_the_right_bytes_then_completes()
    {
        var h = Portal(3);
        var put = new Putter();
        var r = await new ResumableUploader(C(h), put, new InMemoryUploadMemory(), delay: NoWait).UploadAsync(File10());
        Assert.Equal("s1", r.StagingId);
        Assert.Single(r.Layers);
        var byUrl = put.Puts.OrderBy(p => p.Url).ToList();
        Assert.Equal(new byte[] { 0, 1, 2, 3 }, byUrl[0].Body);
        Assert.Equal(new byte[] { 4, 5, 6, 7 }, byUrl[1].Body);
        Assert.Equal(new byte[] { 8, 9 }, byUrl[2].Body);
        Assert.DoesNotContain(h.Calls, c => c.Url.Contains("store.test")); // parts go straight to storage through the putter
    }

    [Fact]
    public async Task Reports_progress_up_to_the_whole_file()
    {
        var seen = new List<UploadProgress>();
        await new ResumableUploader(C(Portal(3)), new Putter(), new InMemoryUploadMemory(), concurrency: 1, delay: NoWait)
            .UploadAsync(File10(), new Progress<UploadProgress>(seen.Add));
        await Task.Delay(50);
        Assert.Equal(10, seen.Max(p => p.BytesUploaded));
        Assert.All(seen, p => Assert.Equal(10, p.TotalBytes));
    }

    [Fact]
    public async Task A_failed_part_is_tried_again_after_a_wait()
    {
        var waits = new List<TimeSpan>();
        var put = new Putter { Fail = (url, tries) => url.Contains("p2") && tries <= 2 ? new PartPutException(500) : null };
        await new ResumableUploader(C(Portal(3)), put, new InMemoryUploadMemory(), delay: (d, ct) => { lock (waits) waits.Add(d); return Task.CompletedTask; }).UploadAsync(File10());
        Assert.Equal(3, put.Puts.Count);
        Assert.Equal(new[] { TimeSpan.FromSeconds(1), TimeSpan.FromSeconds(3) }, waits.OrderBy(w => w));
    }

    [Fact]
    public async Task A_rewritten_file_with_the_same_name_size_and_time_does_not_resume_the_old_upload()
    {
        var path = File10();
        var mem = new InMemoryUploadMemory();
        mem.Save(Key(path), new SavedUpload("h-old"));
        var stamp = File.GetLastWriteTimeUtc(path);
        File.WriteAllBytes(path, Enumerable.Range(0, 10).Select(i => (byte)(i + 1)).ToArray()); // same size, other bytes
        File.SetLastWriteTimeUtc(path, stamp); // same time too
        var h = Portal(3, "h-new", status: """{"sizeBytes":10,"partSize":4,"partCount":3,"uploadedParts":[{"partNumber":1,"size":4},{"partNumber":2,"size":4},{"partNumber":3,"size":2}]}""");
        var put = new Putter();
        await new ResumableUploader(C(h), put, mem, delay: NoWait).UploadAsync(path);
        Assert.DoesNotContain(h.Calls, c => c.Url.EndsWith("/ingest/upload/status"));
        Assert.Contains(h.Calls, c => c.Url.EndsWith("/ingest/upload/start"));
        Assert.Equal(3, put.Puts.Count);
    }

    [Fact]
    public async Task Start_sends_the_files_sha256_and_a_refused_finish_forgets_the_handle()
    {
        var path = File10();
        var mem = new InMemoryUploadMemory();
        var h = Portal(3);
        h.On(HttpMethod.Post, "/ingest/upload/complete", """{"message":"Some other wording.","code":"upload_content_mismatch"}""", System.Net.HttpStatusCode.Conflict);
        await Assert.ThrowsAsync<PortalException>(() => new ResumableUploader(C(h), new Putter(), mem, delay: NoWait).UploadAsync(path));
        var start = JsonDocument.Parse(h.Calls.First(c => c.Url.EndsWith("/ingest/upload/start")).Body).RootElement;
        Assert.Equal(await ResumableUploader.Sha256Async(path), start.GetProperty("sha256").GetString());
        Assert.Null(mem.Load(Key(path)));
    }

    [Fact]
    public async Task Hashing_reports_checking_progress_before_anything_is_sent()
    {
        var path = File10();
        var seen = new List<UploadProgress>();
        await new ResumableUploader(C(Portal(3)), new Putter(), new InMemoryUploadMemory(), concurrency: 1, delay: NoWait).UploadAsync(path, new SyncProgress(seen.Add));
        Assert.True(seen.First().Checking);
        Assert.Equal(10, seen.First().BytesUploaded);
        Assert.Contains(seen, p => !p.Checking);
        // Every "checking" report is delivered before the first upload report, so old words never reach the screen late.
        var firstUpload = seen.FindIndex(p => !p.Checking);
        Assert.DoesNotContain(seen.Skip(firstUpload), p => p.Checking);
    }

    [Fact]
    public async Task A_progress_handler_that_throws_does_not_stop_the_upload()
    {
        var up = await new ResumableUploader(C(Portal(3)), new Putter(), new InMemoryUploadMemory(), concurrency: 1, delay: NoWait).UploadAsync(File10(), new ThrowingUploadProgress());
        Assert.NotNull(up);
    }

    private sealed class ThrowingUploadProgress : IProgress<UploadProgress>
    {
        public void Report(UploadProgress value) => throw new InvalidOperationException("the window is closed");
    }

    private sealed class SyncProgress : IProgress<UploadProgress>
    {
        private readonly Action<UploadProgress> _a;
        public SyncProgress(Action<UploadProgress> a) => _a = a;
        public void Report(UploadProgress v) { lock (this) _a(v); }
    }

    [Fact]
    public async Task An_older_portal_that_does_not_know_the_sha256_is_called_too_old()
    {
        var h = Portal(3);
        h.On(HttpMethod.Post, "/ingest/upload/start", """{"message":["property sha256 should not exist"]}""", System.Net.HttpStatusCode.BadRequest);
        await Assert.ThrowsAsync<PortalTooOldException>(() => new ResumableUploader(C(h), new Putter(), new InMemoryUploadMemory(), delay: NoWait).UploadAsync(File10()));
    }

    [Fact]
    public async Task A_mismatch_is_recognised_by_its_code_not_its_words()
    {
        var path = File10();
        var mem = new InMemoryUploadMemory();
        var h = Portal(3);
        h.On(HttpMethod.Post, "/ingest/upload/complete", """{"message":"The file that arrived is not the file that was sent: its content check differs."}""", System.Net.HttpStatusCode.Conflict);
        await Assert.ThrowsAsync<PortalException>(() => new ResumableUploader(C(h), new Putter(), mem, delay: NoWait).UploadAsync(path));
        Assert.NotNull(mem.Load(Key(path))); // same words, no code: the handle stays for a resume
    }

    [Fact]
    public void The_resume_file_is_in_the_local_app_data_folder()
    {
        Assert.Equal(Path.Combine("x", "GratisGIS", "ArcGISPro", "uploads.json"), UploadMemoryPath.For("x"));
    }

    [Fact]
    public async Task A_part_that_never_arrives_stops_the_upload_but_keeps_the_handle_for_a_resume()
    {
        var mem = new InMemoryUploadMemory();
        var put = new Putter { Fail = (url, _) => url.Contains("p3") ? new PartPutException(null) : null };
        var up = new ResumableUploader(C(Portal(3)), put, mem, delay: NoWait);
        var path = File10();
        var ex = await Assert.ThrowsAsync<PortalException>(() => up.UploadAsync(path));
        Assert.Contains("Part 3 of 3", ex.Message);
        Assert.NotNull(mem.Load(Key(path)));
    }

    [Fact]
    public async Task An_expired_address_gets_one_new_address_before_it_counts_as_a_failure()
    {
        var path = Path.Combine(_dir, "small.bin");
        File.WriteAllBytes(path, new byte[] { 1, 2 });
        var h = new FakeHandler()
            .On(HttpMethod.Post, "/ingest/upload/start", """{"handle":"h","sizeBytes":2,"partSize":4,"partCount":1}""")
            .On(HttpMethod.Post, "/ingest/upload/sign", _ => FakeHandler.Json($"{{\"parts\":[{{\"partNumber\":1,\"url\":\"https://store.test/p1-{Guid.NewGuid():N}\"}}]}}"))
            .On(HttpMethod.Post, "/ingest/upload/complete", """{"stagingId":"s2","layers":[]}""");
        var firstUrl = "";
        var put = new Putter { Fail = (url, _) => { if (firstUrl == "") firstUrl = url; return url == firstUrl ? new PartPutException(403) : null; } };
        var r = await new ResumableUploader(C(h), put, new InMemoryUploadMemory(), delay: NoWait).UploadAsync(path);
        Assert.Equal("s2", r.StagingId);
        Assert.Single(put.Puts);
        Assert.Equal(2, h.Calls.Count(c => c.Url.EndsWith("/ingest/upload/sign")));
    }

    [Fact]
    public async Task Continues_a_dropped_upload_with_only_the_parts_the_portal_lacks()
    {
        var path = File10();
        var mem = new InMemoryUploadMemory();
        mem.Save(Key(path), new SavedUpload("h1"));
        var h = Portal(3, status: """{"sizeBytes":10,"partSize":4,"partCount":3,"uploadedParts":[{"partNumber":1,"size":4},{"partNumber":2,"size":4}]}""");
        var put = new Putter();
        var seen = new List<UploadProgress>();
        await new ResumableUploader(C(h), put, mem, concurrency: 1, delay: NoWait).UploadAsync(path, new Progress<UploadProgress>(seen.Add));
        Assert.Single(put.Puts);
        Assert.Equal(new byte[] { 8, 9 }, put.Puts[0].Body);
        Assert.DoesNotContain(h.Calls, c => c.Url.EndsWith("/ingest/upload/start"));
        await Task.Delay(50);
        Assert.True(seen.First(p => !p.Checking).Resumed);
    }

    [Fact]
    public async Task A_part_stored_with_the_wrong_size_is_sent_again()
    {
        var path = File10();
        var mem = new InMemoryUploadMemory();
        mem.Save(Key(path), new SavedUpload("h1"));
        var h = Portal(3, status: """{"sizeBytes":10,"partSize":4,"partCount":3,"uploadedParts":[{"partNumber":1,"size":4},{"partNumber":2,"size":3},{"partNumber":3,"size":2}]}""");
        var put = new Putter();
        await new ResumableUploader(C(h), put, mem, delay: NoWait).UploadAsync(path);
        Assert.Single(put.Puts);
        Assert.Equal(new byte[] { 4, 5, 6, 7 }, put.Puts[0].Body);
    }

    [Fact]
    public async Task A_handle_the_portal_no_longer_knows_starts_a_new_upload()
    {
        var path = File10();
        var mem = new InMemoryUploadMemory();
        var key = Key(path);
        mem.Save(key, new SavedUpload("old"));
        var h = Portal(3, handle: "fresh").On(HttpMethod.Post, "/ingest/upload/status", """{"message":"This upload is no longer valid."}""", HttpStatusCode.BadRequest);
        var put = new Putter();
        await new ResumableUploader(C(h), put, mem, delay: NoWait).UploadAsync(path);
        Assert.Equal(3, put.Puts.Count);
        Assert.Contains(h.Calls, c => c.Url.EndsWith("/ingest/upload/start"));
        Assert.Null(mem.Load(key)); // cleared on completion
    }

    [Fact]
    public async Task Stopping_the_upload_aborts_it_on_the_portal_and_forgets_it()
    {
        var path = File10();
        var mem = new InMemoryUploadMemory();
        var h = Portal(3);
        using var cts = new CancellationTokenSource();
        var put = new Putter { Fail = (_, _) => { cts.Cancel(); return null; } };
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => new ResumableUploader(C(h), put, mem, concurrency: 1, delay: NoWait).UploadAsync(path, null, cts.Token));
        Assert.Contains(h.Calls, c => c.Url.EndsWith("/ingest/upload/abort"));
        Assert.Null(mem.Load(Key(path)));
    }

    [Fact]
    public void The_file_memory_survives_a_new_instance_and_a_damaged_file_is_empty()
    {
        var p = Path.Combine(_dir, "mem", "uploads.json");
        new FileUploadMemory(p).Save("k", new SavedUpload("h"));
        Assert.Equal("h", new FileUploadMemory(p).Load("k")!.Handle);
        File.WriteAllText(p, "{not json");
        Assert.Null(new FileUploadMemory(p).Load("k"));
        new FileUploadMemory(p).Save("k2", new SavedUpload("h2"));
        Assert.Equal("h2", new FileUploadMemory(p).Load("k2")!.Handle);
    }
}

public class CopyJobTests
{
    private static PortalClient C(FakeHandler h) => new(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k"));
    private static Task NoWait(TimeSpan d, CancellationToken ct) => Task.CompletedTask;
    private static string Job(string status, int done = 0, int total = 100, string? err = null) =>
        $$"""{"id":"j1","status":"{{status}}","totalFeatures":{{total}},"processedFeatures":{{done}},"errorMessage":{{(err is null ? "null" : JsonSerializer.Serialize(err))}}}""";

    [Fact]
    public async Task Starts_a_replace_that_keeps_the_ids_and_refuses_an_edited_layer()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "/import-jobs", Job("queued"));
        await new CopyJobs(C(h), NoWait).StartAsync("i", "main", "stg", "Parcels", "GlobalID", "run-1");
        var b = JsonDocument.Parse(h.Calls.Single().Body).RootElement;
        Assert.Equal("replace", b.GetProperty("mode").GetString());
        Assert.Equal("GlobalID", b.GetProperty("idColumn").GetString());
        Assert.True(b.GetProperty("replaceOnlyIfUnedited").GetBoolean());
        Assert.Equal("Parcels", b.GetProperty("sourceLayerName").GetString());
    }

    [Fact]
    public async Task Waits_until_the_job_succeeds_and_reports_progress()
    {
        var answers = new Queue<string>(new[] { Job("running", 10), Job("running", 60), Job("succeeded", 100) });
        var h = new FakeHandler().On(HttpMethod.Get, "/import-jobs/j1", _ => FakeHandler.Json(answers.Dequeue()));
        var fractions = new List<double>();
        var job = await new CopyJobs(C(h), NoWait).WaitAsync(ImportJob.FromJson(JsonDocument.Parse(Job("queued", 0)).RootElement), TimeSpan.FromSeconds(2), new SyncProgress<(double, string)>(p => fractions.Add(p.Item1)));
        Assert.Equal("succeeded", job.Status);
        Assert.Equal(1.0, fractions.Max());
    }

    [Fact]
    public async Task A_progress_handler_that_throws_does_not_stop_the_wait()
    {
        var answers = new Queue<string>(new[] { Job("running", 10), Job("succeeded", 100) });
        var h = new FakeHandler().On(HttpMethod.Get, "/import-jobs/j1", _ => FakeHandler.Json(answers.Dequeue()));
        var job = await new CopyJobs(C(h), NoWait).WaitAsync(ImportJob.FromJson(JsonDocument.Parse(Job("queued", 0)).RootElement), TimeSpan.FromSeconds(2), new ThrowingProgress<(double, string)>());
        Assert.Equal("succeeded", job.Status);
    }

    private sealed class ThrowingProgress<T> : IProgress<T>
    {
        public void Report(T value) => throw new InvalidOperationException("the window is closed");
    }

    [Fact]
    public async Task A_failed_job_throws_with_the_portals_words()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/import-jobs/j1", Job("failed", err: "The portal copy of this layer has been edited since it was last copied. Nothing was replaced."));
        var ex = await Assert.ThrowsAsync<CopyJobFailedException>(() => new CopyJobs(C(h), NoWait).WaitAsync(ImportJob.FromJson(JsonDocument.Parse(Job("queued")).RootElement), TimeSpan.Zero));
        Assert.Contains("Nothing was replaced", ex.Message);
        Assert.False(ex.Cancelled);
    }

    [Fact]
    public async Task A_short_network_drop_while_waiting_does_not_lose_the_copy()
    {
        var calls = 0;
        var h = new FakeHandler().On(HttpMethod.Get, "/import-jobs/j1", _ => ++calls <= 3 ? FakeHandler.Json("{}", HttpStatusCode.BadGateway) : FakeHandler.Json(Job("succeeded", 100)));
        var job = await new CopyJobs(C(h), NoWait).WaitAsync(ImportJob.FromJson(JsonDocument.Parse(Job("running")).RootElement), TimeSpan.Zero);
        Assert.Equal("succeeded", job.Status);
        Assert.Equal(4, calls);
    }

    [Fact]
    public async Task Gives_up_after_many_failed_asks_and_says_the_copy_keeps_running()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/import-jobs/j1", _ => FakeHandler.Json("{}", HttpStatusCode.ServiceUnavailable));
        var ex = await Assert.ThrowsAsync<PortalException>(() => new CopyJobs(C(h), NoWait).WaitAsync(ImportJob.FromJson(JsonDocument.Parse(Job("running")).RootElement), TimeSpan.Zero));
        Assert.Contains("keeps running on the portal", ex.Message);
        Assert.Equal(CopyJobs.MaxAskFailuresInARow, h.Calls.Count);
    }

    [Fact]
    public async Task A_refusal_is_not_asked_again()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/import-jobs/j1", """{"message":"no"}""", HttpStatusCode.Forbidden);
        await Assert.ThrowsAsync<PortalException>(() => new CopyJobs(C(h), NoWait).WaitAsync(ImportJob.FromJson(JsonDocument.Parse(Job("running")).RootElement), TimeSpan.Zero));
        Assert.Single(h.Calls);
    }

    [Fact]
    public async Task Stopping_cancels_the_job_on_the_portal()
    {
        var h = new FakeHandler()
            .On(HttpMethod.Get, "/import-jobs/j1", Job("running", 5))
            .On(HttpMethod.Post, "/import-jobs/j1/cancel", Job("cancelled"));
        using var cts = new CancellationTokenSource();
        var jobs = new CopyJobs(C(h), (d, ct) => { cts.Cancel(); return Task.CompletedTask; });
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => jobs.WaitAsync(ImportJob.FromJson(JsonDocument.Parse(Job("running")).RootElement), TimeSpan.Zero, null, cts.Token));
        Assert.Contains(h.Calls, c => c.Url.EndsWith("/import-jobs/j1/cancel"));
    }

    [Theory]
    [InlineData("cancelled", StopOutcome.Stopped)]
    [InlineData("succeeded", StopOutcome.AlreadyFinished)]
    public async Task Stopping_keeps_asking_until_the_job_is_over_and_says_how_it_ended(string finalStatus, StopOutcome expected)
    {
        var asks = 0;
        var h = new FakeHandler()
            .On(HttpMethod.Post, "/import-jobs/j1/cancel", Job("running"))
            .On(HttpMethod.Get, "/import-jobs/j1", _ => FakeHandler.Json(++asks < 3 ? Job("running") : Job(finalStatus)));
        using var cts = new CancellationTokenSource();
        var jobs = new CopyJobs(C(h), (d, ct) => { cts.Cancel(); return Task.CompletedTask; });
        var ex = await Assert.ThrowsAsync<CopyStoppedException>(() => jobs.WaitAsync(ImportJob.FromJson(JsonDocument.Parse(Job("running")).RootElement), TimeSpan.Zero, null, cts.Token));
        Assert.Equal(expected, ex.Outcome);
    }

    [Fact]
    public async Task Stopping_keeps_waiting_past_a_minute_while_the_cancel_is_pending_and_the_worker_is_alive()
    {
        var beats = 0;
        var asks = 0;
        var h = new FakeHandler()
            .On(HttpMethod.Post, "/import-jobs/j1/cancel", Job("running"))
            .On(HttpMethod.Get, "/import-jobs/j1", _ =>
            {
                asks++;
                return FakeHandler.Json(asks < 200
                    ? $$"""{"id":"j1","status":"running","cancelRequested":true,"lastHeartbeatAt":"beat-{{++beats}}","processedFeatures":0}"""
                    : Job("cancelled"));
            });
        using var cts = new CancellationTokenSource();
        var jobs = new CopyJobs(C(h), (d, ct) => { cts.Cancel(); return Task.CompletedTask; });
        var ex = await Assert.ThrowsAsync<CopyStoppedException>(() => jobs.WaitAsync(ImportJob.FromJson(JsonDocument.Parse(Job("running")).RootElement), TimeSpan.Zero, null, cts.Token));
        Assert.Equal(StopOutcome.Stopped, ex.Outcome);
        Assert.True(asks > 60);
    }

    [Fact]
    public async Task A_pending_cancel_with_a_worker_that_stays_alive_ends_as_still_stopping_after_the_longest_wait()
    {
        var beats = 0;
        var h = new FakeHandler()
            .On(HttpMethod.Post, "/import-jobs/j1/cancel", Job("running"))
            .On(HttpMethod.Get, "/import-jobs/j1", _ => FakeHandler.Json($$"""{"id":"j1","status":"running","cancelRequested":true,"lastHeartbeatAt":"beat-{{++beats}}","processedFeatures":0}"""));
        using var cts = new CancellationTokenSource();
        var jobs = new CopyJobs(C(h), (d, ct) => { cts.Cancel(); return Task.CompletedTask; });
        var ex = await Assert.ThrowsAsync<CopyStoppedException>(() => jobs.WaitAsync(ImportJob.FromJson(JsonDocument.Parse(Job("running")).RootElement), TimeSpan.Zero, null, cts.Token));
        Assert.Equal(StopOutcome.StillStopping, ex.Outcome);
        Assert.StartsWith("Still stopping", ex.Message);
    }

    [Fact]
    public async Task A_pending_cancel_whose_heartbeat_stopped_is_unknown_after_a_minute()
    {
        var h = new FakeHandler()
            .On(HttpMethod.Post, "/import-jobs/j1/cancel", Job("running"))
            .On(HttpMethod.Get, "/import-jobs/j1", """{"id":"j1","status":"running","cancelRequested":true,"lastHeartbeatAt":"frozen","processedFeatures":0}""");
        using var cts = new CancellationTokenSource();
        var jobs = new CopyJobs(C(h), (d, ct) => { cts.Cancel(); return Task.CompletedTask; });
        var ex = await Assert.ThrowsAsync<CopyStoppedException>(() => jobs.WaitAsync(ImportJob.FromJson(JsonDocument.Parse(Job("running")).RootElement), TimeSpan.Zero, null, cts.Token));
        Assert.Equal(StopOutcome.Unknown, ex.Outcome);
    }

    [Fact]
    public async Task Stopping_without_a_final_answer_names_the_job()
    {
        var h = new FakeHandler()
            .On(HttpMethod.Post, "/import-jobs/j1/cancel", Job("running"))
            .On(HttpMethod.Get, "/import-jobs/j1", Job("running"));
        using var cts = new CancellationTokenSource();
        var jobs = new CopyJobs(C(h), (d, ct) => { cts.Cancel(); return Task.CompletedTask; });
        var ex = await Assert.ThrowsAsync<CopyStoppedException>(() => jobs.WaitAsync(ImportJob.FromJson(JsonDocument.Parse(Job("running")).RootElement), TimeSpan.Zero, null, cts.Token));
        Assert.Equal(StopOutcome.Unknown, ex.Outcome);
        Assert.Contains("j1", ex.Message);
    }

    [Fact]
    public async Task An_older_portal_that_does_not_know_the_run_id_is_called_too_old_when_the_copy_starts()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "/import-jobs", """{"message":["property runId should not exist"]}""", System.Net.HttpStatusCode.BadRequest);
        await Assert.ThrowsAsync<PortalTooOldException>(() => new CopyJobs(C(h), NoWait).StartAsync("i", "main", "stg", "Parcels", "GlobalID", "run-9"));
    }

    [Fact]
    public async Task The_edit_guard_is_always_sent_and_the_run_id_rides_along()
    {
        var h = new FakeHandler().On(HttpMethod.Post, "/import-jobs", Job("queued"));
        await new CopyJobs(C(h), NoWait).StartAsync("i", "main", "stg", "Parcels", "GlobalID", "run-9");
        var b = JsonDocument.Parse(h.Calls.Single().Body).RootElement;
        Assert.True(b.GetProperty("replaceOnlyIfUnedited").GetBoolean());
        Assert.Equal("run-9", b.GetProperty("runId").GetString());
    }
}

/// <summary>Reports on the calling thread, so a test reads the values without waiting for a thread pool callback.</summary>
internal sealed class SyncProgress<T> : IProgress<T>
{
    private readonly Action<T> _a;
    public SyncProgress(Action<T> a) => _a = a;
    public void Report(T value) => _a(value);
}
