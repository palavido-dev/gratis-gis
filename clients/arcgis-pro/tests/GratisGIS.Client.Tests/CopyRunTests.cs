// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Net;
using System.Text.Json;
using GratisGIS.Client;
using GratisGIS.Client.Move;
using GratisGIS.Client.Publish;
using Xunit;

namespace GratisGIS.Client.Tests;

public class CopyRunTests
{
    private const string Item = "item-1";
    private const string Point = "SDE state 4711";
    private const string Key = "https://portal.test|u1|item-1|main";
    private const string Sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    private const string Sha2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    private static PortalClient C(FakeHandler h) => new(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k"));
    private static Task NoWait(TimeSpan d, CancellationToken ct) => Task.CompletedTask;

    /// <summary>A portal that keeps the move state, the jobs and the facts the way the real one answers.</summary>
    private sealed class Portal
    {
        public string? State; public string? Run; public bool RepeatAllowed; public string? RepeatReason;
        public long Inserted = 10;
        public string JobStatus = "succeeded"; public string? JobWarning; public string? JobError;
        public readonly List<string> Order = new();
        public readonly List<(string Id, string Status, string RunId, string Staging)> Jobs = new();
        public string? CopyBody, CopiedBody;
        /// <summary>Fail the request whose label matches, once, the way a lost answer does: the step is still applied when <see cref="ApplyBeforeFail"/>.</summary>
        public string? FailOnce; public bool ApplyBeforeFail;
        public Func<string, bool>? ForeignAfterStart;

        private bool Boom(string label) { if (FailOnce == label) { FailOnce = null; return true; } return false; }

        public FakeHandler Handler()
        {
            var h = new FakeHandler();
            // Later routes win, and the move-state URLs also contain the item URL, so the item route goes first.
            h.On(HttpMethod.Get, "/items/" + Item, _ => FakeHandler.Json(FactsJson()));
            h.On(HttpMethod.Get, "/move-state", _ => FakeHandler.Json(StateJson()));
            h.On(HttpMethod.Post, "/move-state", req =>
            {
                var b = JsonDocument.Parse(req.Content!.ReadAsStringAsync().Result).RootElement;
                var to = b.GetProperty("state").GetString()!;
                var label = "step:" + to;
                var fail = Boom(label);
                if (fail && !ApplyBeforeFail) return FakeHandler.Json("{\"message\":\"down\"}", HttpStatusCode.ServiceUnavailable);
                Order.Add(label);
                if (to == "copying")
                    Run = b.TryGetProperty("nextRunId", out var n) ? n.GetString() : b.GetProperty("runId").GetString();
                if (to == "copied") CopiedBody = b.ToString();
                State = to;
                return fail ? FakeHandler.Json("{\"message\":\"down\"}", HttpStatusCode.ServiceUnavailable) : FakeHandler.Json(StateJson());
            });
            h.On(HttpMethod.Get, "/layers/main/import-jobs", req =>
            {
                Order.Add("list");
                var run = System.Web.HttpUtility.ParseQueryString(req.RequestUri!.Query)["runId"];
                var rows = Jobs.Where(j => j.RunId == run && j.Status != "failed").Reverse().Select(j => JobJson(j.Id, j.Status));
                return FakeHandler.Json("[" + string.Join(",", rows) + "]");
            });
            h.On(HttpMethod.Post, "/import-jobs", req =>
            {
                var fail = Boom("copy");
                var b = JsonDocument.Parse(req.Content!.ReadAsStringAsync().Result).RootElement;
                if (fail && !ApplyBeforeFail) return FakeHandler.Json("{\"message\":\"down\"}", HttpStatusCode.ServiceUnavailable);
                Order.Add("copy");
                CopyBody = b.ToString();
                var id = "j" + (Jobs.Count + 1);
                Jobs.Add((id, JobStatus, b.GetProperty("runId").GetString()!, b.GetProperty("stagingId").GetString()!));
                return fail ? FakeHandler.Json("{\"message\":\"down\"}", HttpStatusCode.ServiceUnavailable) : FakeHandler.Json(JobJson(id, JobStatus));
            });
            h.On(HttpMethod.Get, "/import-jobs/j", req =>
            {
                var id = req.RequestUri!.AbsolutePath.Split('/').Last();
                var j = Jobs.FirstOrDefault(x => x.Id == id);
                return j.Id is null ? FakeHandler.Json("{\"message\":\"gone\"}", HttpStatusCode.NotFound) : FakeHandler.Json(JobJson(j.Id, j.Status));
            });
            return h;
        }

        private string FactsJson()
        {
            var mv = State is null ? "null" : "{\"state\":\"" + State + "\",\"runId\":\"" + Run + "\"}";
            return "{\"data\":{\"layers\":[{\"id\":\"main\",\"moveRepeat\":{\"allowed\":" + (RepeatAllowed ? "true" : "false")
                + ",\"reason\":" + JsonSerializer.Serialize(RepeatReason) + "},\"moveState\":" + mv + "}]}}";
        }

        private string StateJson() =>
            State is null
                ? "{\"moveState\":null,\"incomplete\":false,\"next\":[\"copying\"]}"
                : "{\"moveState\":{\"state\":\"" + State + "\",\"runId\":\"" + Run + "\",\"history\":[{\"state\":\"copying\",\"at\":\"2026-12-24T10:00:00Z\",\"byName\":\"sam\"}]},\"incomplete\":" + (State == "copying" ? "true" : "false") + ",\"next\":[]}";

        private string JobJson(string id, string status) =>
            "{\"id\":\"" + id + "\",\"status\":\"" + status + "\",\"totalFeatures\":10,\"processedFeatures\":10,\"insertedFeatures\":" + Inserted
            + ",\"errorMessage\":" + JsonSerializer.Serialize(JobError) + ",\"warning\":" + JsonSerializer.Serialize(JobWarning) + "}";
    }

    private sealed class Rig
    {
        public readonly Portal P;
        public readonly ICopyRunMemory Memory;
        public string User = "u1";
        public long StagedCount = 10;
        public int Uploads;
        public Func<Task>? UploadHook;
        public Rig(Portal p, ICopyRunMemory? memory = null) { P = p; Memory = memory ?? new InMemoryCopyRunMemory(); }

        public CopyRunner Runner()
        {
            var c = C(P.Handler());
            return new CopyRunner(c, new MoveApi(c), new CopyJobs(c, NoWait), async (path, prog, ct) =>
            {
                P.Order.Add("upload"); Uploads++;
                if (UploadHook is not null) await UploadHook();
                return new StageResult("stg-" + Uploads, new[] { new ProbeLayer("Parcels", null, Array.Empty<ProbeField>(), StagedCount) });
            }, Memory, User, TimeSpan.Zero);
        }
    }

    private static CopyRunRequest Req(long count = 10, string point = Point, string sha = Sha) => new(Item, "main", "layer.gdb.zip", "Parcels", "GlobalID", count, point) { FileSha256 = sha };
    private static readonly string[] Full = { "step:copying", "upload", "copy", "step:copied" };

    private static IEnumerable<string> Steps(Portal p) => p.Order.Where(o => o != "list");

    [Fact]
    public async Task A_first_copy_goes_in_order_records_the_source_point_and_lets_go_of_its_notes()
    {
        var p = new Portal(); var rig = new Rig(p);
        var r = await rig.Runner().RunAsync(Req());
        Assert.Equal(Full, Steps(p));
        Assert.False(r.WasRepeat);
        Assert.Equal(10, r.Inserted);
        Assert.Equal("copied", p.State);
        var body = JsonDocument.Parse(p.CopyBody!).RootElement;
        Assert.Equal(r.RunId, body.GetProperty("runId").GetString());
        Assert.True(body.GetProperty("replaceOnlyIfUnedited").GetBoolean());
        Assert.Equal(Point, JsonDocument.Parse(p.CopiedBody!).RootElement.GetProperty("sourcePoint").GetString());
        Assert.Null(rig.Memory.Load(Key));
    }

    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    public async Task Without_a_source_point_the_runner_refuses_and_touches_nothing(string point)
    {
        var p = new Portal();
        await Assert.ThrowsAsync<ArgumentException>(() => new Rig(p).Runner().RunAsync(Req(10, point)));
        Assert.Empty(p.Order);
    }

    // ===== counts =====

    [Fact]
    public async Task A_file_with_fewer_rows_than_the_source_never_reaches_the_layer()
    {
        var p = new Portal(); var rig = new Rig(p) { StagedCount = 9 };
        var ex = await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req(10)));
        Assert.Contains("holds 9 rows but the source had 10", ex.Message);
        Assert.DoesNotContain("copy", Steps(p));
        Assert.Equal("copying", p.State);
    }

    [Fact]
    public async Task Rows_the_portal_left_out_keep_the_layer_in_copying_and_say_how_many()
    {
        var p = new Portal { Inserted = 7 }; var rig = new Rig(p);
        var ex = await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req(10)));
        Assert.Contains("3 of 10 rows are missing", ex.Message);
        Assert.Equal("copying", p.State);
        Assert.DoesNotContain("step:copied", Steps(p));
    }

    [Fact]
    public async Task More_rows_than_the_source_is_also_not_a_match()
    {
        var p = new Portal { Inserted = 12 };
        var ex = await Assert.ThrowsAsync<CopyInterruptedException>(() => new Rig(p).Runner().RunAsync(Req(10)));
        Assert.Contains("2 more rows", ex.Message);
    }

    [Fact]
    public void An_unknown_count_is_never_a_match()
    {
        Assert.NotNull(CopyRunner.CountProblem(10, 10, null));
        Assert.Null(CopyRunner.CountProblem(10, 10, 10));
        Assert.Null(CopyRunner.CountProblem(10, null, 10));
    }

    // ===== repeat and ownership =====

    [Fact]
    public async Task A_repeat_is_refused_unless_the_portal_says_it_is_allowed()
    {
        var p = new Portal { State = "copied", Run = "run-1", RepeatAllowed = false, RepeatReason = "A phone has read this layer." };
        var ex = await Assert.ThrowsAsync<CopyNotAllowedException>(() => new Rig(p).Runner().RunAsync(Req()));
        Assert.Equal("A phone has read this layer.", ex.Message);
        Assert.Empty(p.Order);
    }

    [Fact]
    public async Task A_repeat_names_the_current_run_and_proposes_its_own_new_one()
    {
        var p = new Portal { State = "verified", Run = "run-1", RepeatAllowed = true };
        var rig = new Rig(p);
        var r = await rig.Runner().RunAsync(Req());
        Assert.True(r.WasRepeat);
        Assert.NotEqual("run-1", r.RunId);
        Assert.Equal(r.RunId, p.Run);
        Assert.Equal(Full, Steps(p));
    }

    [Fact]
    public async Task Nobody_carries_on_with_an_unfinished_run_without_the_notes_or_with_someone_elses_run_id()
    {
        var p = new Portal { State = "copying", Run = "theirs" };
        var ex = await Assert.ThrowsAsync<CopyNoRecordException>(() => new Rig(p).Runner().RunAsync(Req()));
        Assert.Contains("no record of it", ex.Message);
        Assert.Contains("sam", ex.Message);
        Assert.Empty(p.Order);
        var rig = new Rig(p);
        rig.Memory.Save(Key, new SavedRun("not-theirs", Sha256: Sha));
        await Assert.ThrowsAsync<MoveForeignRunException>(() => rig.Runner().RunAsync(Req()));
    }

    [Fact]
    public async Task A_layer_that_was_switched_cannot_be_copied_again_from_there()
    {
        var p = new Portal { State = "switched", Run = "r" };
        await Assert.ThrowsAsync<CopyNotAllowedException>(() => new Rig(p).Runner().RunAsync(Req()));
    }

    // ===== the run id is saved first and is in every error =====

    [Fact]
    public async Task The_run_id_is_saved_before_the_first_request_that_uses_it()
    {
        var p = new Portal { FailOnce = "step:copying" };
        var rig = new Rig(p);
        var ex = await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req()));
        Assert.Equal(ex.RunId, rig.Memory.Load(Key)!.RunId);
        Assert.Null(p.State);
    }

    [Fact]
    public async Task A_start_that_never_reached_the_portal_is_simply_started_again()
    {
        var p = new Portal { FailOnce = "step:copying" };
        var rig = new Rig(p);
        await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req()));
        var r = await rig.Runner().RunAsync(Req());
        Assert.Equal("copied", p.State);
        Assert.False(r.Resumed);
        Assert.Equal(1, Steps(p).Count(s => s == "step:copying"));
    }

    [Fact]
    public async Task A_start_whose_answer_was_lost_is_recognised_as_ours_by_its_saved_id()
    {
        var p = new Portal { FailOnce = "step:copying", ApplyBeforeFail = true };
        var rig = new Rig(p);
        var r = await rig.Runner().RunAsync(Req());
        Assert.Equal(p.Run, r.RunId);
        Assert.Equal(Full, Steps(p));
    }

    [Fact]
    public async Task A_repeat_whose_answer_was_lost_is_reconciled_exactly_by_the_id_it_proposed()
    {
        var p = new Portal { State = "copied", Run = "run-1", RepeatAllowed = true, FailOnce = "step:copying", ApplyBeforeFail = true };
        var r = await new Rig(p).Runner().RunAsync(Req());
        Assert.True(r.WasRepeat);
        Assert.Equal(p.Run, r.RunId);
        Assert.NotEqual("run-1", r.RunId);
    }

    [Fact]
    public async Task Photos_and_copied_errors_carry_the_run_id()
    {
        var p = new Portal(); var rig = new Rig(p);
        var ex1 = await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req(), null, (run, job, ct) => throw new InvalidOperationException("photo 3 failed")));
        Assert.Equal(p.Run, ex1.RunId);
        Assert.Equal("photo 3 failed", ex1.Message);

        var q = new Portal { FailOnce = "step:copied" };
        var ex2 = await Assert.ThrowsAsync<CopyInterruptedException>(() => new Rig(q).Runner().RunAsync(Req()));
        Assert.Equal(q.Run, ex2.RunId);
    }

    [Fact]
    public async Task A_stop_by_the_person_also_names_the_run()
    {
        var p = new Portal(); var rig = new Rig(p) { UploadHook = () => throw new OperationCanceledException() };
        var ex = await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req()));
        Assert.Equal(p.Run, ex.RunId);
    }

    // ===== a crash after every step =====

    [Fact]
    public async Task Crash_during_the_upload_continues_the_same_run_without_a_second_start()
    {
        var p = new Portal(); var rig = new Rig(p);
        rig.UploadHook = () => throw new IOException("power");
        await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req()));
        var run = p.Run;
        rig.UploadHook = null;
        var r = await rig.Runner().RunAsync(Req());
        Assert.True(r.Resumed);
        Assert.Equal(run, r.RunId);
        Assert.Equal(1, Steps(p).Count(s => s == "step:copying"));
        Assert.Equal("copied", p.State);
    }

    [Fact]
    public async Task Crash_after_the_upload_before_the_copy_reuses_the_staged_file()
    {
        var p = new Portal { FailOnce = "copy" }; var rig = new Rig(p);
        await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req()));
        var r = await rig.Runner().RunAsync(Req());
        Assert.Equal(1, rig.Uploads);
        Assert.Equal("copied", p.State);
        Assert.Equal("stg-1", JsonDocument.Parse(p.CopyBody!).RootElement.GetProperty("stagingId").GetString());
        Assert.True(r.Resumed);
    }

    [Fact]
    public async Task Crash_when_the_copy_request_landed_but_its_answer_was_lost_does_not_copy_twice()
    {
        var p = new Portal { FailOnce = "copy", ApplyBeforeFail = true }; var rig = new Rig(p);
        await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req()));
        await rig.Runner().RunAsync(Req());
        Assert.Single(p.Jobs);
        Assert.Equal(1, rig.Uploads);
        Assert.Equal("copied", p.State);
    }

    [Fact]
    public async Task Crash_after_the_copy_finished_only_records_copied_without_a_new_upload_or_replace()
    {
        var p = new Portal(); var rig = new Rig(p);
        await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req(), null, (run, job, ct) => throw new IOException("power")));
        Assert.Equal("copying", p.State);
        var r = await rig.Runner().RunAsync(Req());
        Assert.Equal("copied", p.State);
        Assert.Single(p.Jobs);
        Assert.Equal(1, rig.Uploads);
        Assert.Equal(1, Steps(p).Count(s => s == "copy"));
        Assert.True(r.Resumed);
    }

    [Fact]
    public async Task A_finished_copy_found_after_a_crash_still_has_to_pass_the_count_check()
    {
        var p = new Portal(); var rig = new Rig(p);
        await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req(), null, (run, job, ct) => throw new IOException("power")));
        p.Inserted = 8;
        var ex = await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req()));
        Assert.Contains("2 of 10 rows are missing", ex.Message);
        Assert.Equal("copying", p.State);
    }

    [Fact]
    public async Task Crash_after_copied_was_recorded_but_before_the_notes_were_cleared_ends_the_run_without_new_work()
    {
        var p = new Portal(); var rig = new Rig(p);
        await rig.Runner().RunAsync(Req());
        rig.Memory.Save(Key, new SavedRun(p.Run!, SourcePoint: Point, SourceCount: 10, Sha256: Sha, StagingId: "stg-1", StagedCount: 10, JobId: "j1"));
        var before = p.Order.Count;
        var r = await rig.Runner().RunAsync(Req());
        Assert.True(r.Resumed);
        Assert.Equal(before, p.Order.Count);
        Assert.Null(rig.Memory.Load(Key));
    }

    [Fact]
    public async Task A_saved_file_the_portal_no_longer_has_is_sent_again()
    {
        var p = new Portal { FailOnce = "copy" }; var rig = new Rig(p);
        await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req()));
        var c = rig.Memory.Load(Key)!;
        Assert.Equal("stg-1", c.StagingId);
        // The portal forgets staged files after a while: its answer to the copy request is a 404 once.
        var h = p.Handler();
        h.On(HttpMethod.Post, "/import-jobs", req =>
        {
            var b = JsonDocument.Parse(req.Content!.ReadAsStringAsync().Result).RootElement;
            if (b.GetProperty("stagingId").GetString() == "stg-1") return FakeHandler.Json("{\"message\":\"Staging not found\"}", HttpStatusCode.NotFound);
            p.Order.Add("copy"); p.Jobs.Add(("j9", "succeeded", b.GetProperty("runId").GetString()!, "stg-2"));
            return FakeHandler.Json("{\"id\":\"j9\",\"status\":\"succeeded\",\"insertedFeatures\":10}");
        });
        var cl = C(h);
        var runner = new CopyRunner(cl, new MoveApi(cl), new CopyJobs(cl, NoWait), (path, prog, ct) => { rig.Uploads++; return Task.FromResult(new StageResult("stg-2", new[] { new ProbeLayer("Parcels", null, Array.Empty<ProbeField>(), 10) })); }, rig.Memory, "u1", TimeSpan.Zero);
        var r = await runner.RunAsync(Req());
        Assert.Equal(2, rig.Uploads);
        Assert.Equal("copied", p.State);
        Assert.Equal("j9", r.JobId);
    }

    // ===== ordering and results =====

    [Fact]
    public async Task The_photos_step_runs_after_the_rows_and_the_counts_and_before_copied_and_the_warning_is_passed_on()
    {
        var p = new Portal { JobWarning = "The data is in. Updating the layer's details didn't finish." };
        var rig = new Rig(p);
        string? photoJob = null;
        var r = await rig.Runner().RunAsync(Req(), null, (run, job, ct) => { p.Order.Add("photos"); photoJob = job; return Task.CompletedTask; });
        Assert.Equal(new[] { "step:copying", "upload", "copy", "photos", "step:copied" }, Steps(p));
        // The photos step is given the copy job's own id, which every file of the copy is tagged with.
        Assert.Equal(p.Jobs[0].Id, photoJob);
        Assert.Equal("The data is in. Updating the layer's details didn't finish.", r.Warning);
    }

    [Fact]
    public async Task The_before_step_runs_first_and_a_stop_there_changes_nothing()
    {
        var p = new Portal();
        var rig = new Rig(p);
        await Assert.ThrowsAsync<PhotosStoppedException>(() => rig.Runner().RunAsync(Req(), null, null, CancellationToken.None, _ => throw new PhotosStoppedException(new[] { "Record A: too big." })));
        Assert.Empty(Steps(p));
        Assert.Equal(0, rig.Uploads);
        Assert.Null(p.State);
    }

    [Fact]
    public async Task A_failed_copy_leaves_the_run_open_with_its_id_and_never_records_copied()
    {
        var p = new Portal { JobStatus = "failed", JobError = "Nothing was replaced." };
        var ex = await Assert.ThrowsAsync<CopyInterruptedException>(() => new Rig(p).Runner().RunAsync(Req()));
        Assert.Equal("Nothing was replaced.", ex.Message);
        Assert.Equal(p.Run, ex.RunId);
        Assert.Equal("copying", p.State);
        Assert.DoesNotContain("step:copied", Steps(p));
    }

    [Fact]
    public void The_memory_file_keeps_a_run()
    {
        var dir = Path.Combine(Path.GetTempPath(), "gg-" + Guid.NewGuid());
        var path = CopyRunMemoryPath.For(dir);
        var m = new FileCopyRunMemory(path);
        var run = new SavedRun("r1", true, "r0", "p", 5, Sha, "stg", 5, "j1", new[] { "j0" });
        m.Save("k", run);
        var back = new FileCopyRunMemory(path).Load("k")!;
        Assert.Equal(run with { StaleJobIds = null }, back with { StaleJobIds = null });
        Assert.Equal(new[] { "j0" }, back.StaleJobIds);
        m.Clear("k");
        Directory.Delete(dir, true);
    }

    // ===== notes: damaged, lost, per user, per layer =====

    private static string TempDir() => Path.Combine(Path.GetTempPath(), "gg-" + Guid.NewGuid());

    [Fact]
    public async Task A_damaged_notes_file_stops_the_run_is_never_overwritten_and_can_be_kept_under_another_name()
    {
        var dir = TempDir();
        try
        {
            var mem = new FileCopyRunMemory(CopyRunMemoryPath.For(dir));
            mem.Save(Key, new SavedRun("r1", Sha256: Sha));
            var file = Directory.GetFiles(CopyRunMemoryPath.For(dir), "*.json").Single();
            File.WriteAllText(file, "{ not json");
            var p = new Portal(); var rig = new Rig(p, mem);
            var ex = await Assert.ThrowsAsync<CopyNotesUnreadableException>(() => rig.Runner().RunAsync(Req()));
            Assert.Contains(file, ex.Message);
            Assert.Empty(p.Order);
            Assert.Equal("{ not json", File.ReadAllText(file));
            Assert.Throws<CopyNotesUnreadableException>(() => mem.Save(Key, new SavedRun("r2")));
            Assert.Equal("{ not json", File.ReadAllText(file));
            // The person chooses to start fresh: the file is kept under another name, not deleted.
            var kept = mem.SetAside(Key)!;
            Assert.Equal("{ not json", File.ReadAllText(kept));
            await rig.Runner().RunAsync(Req());
            Assert.Equal("copied", p.State);
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Fact]
    public void Each_layer_has_its_own_file_so_one_layers_notes_never_wipe_anothers_and_no_temp_files_stay()
    {
        var dir = TempDir();
        try
        {
            var path = CopyRunMemoryPath.For(dir);
            var a = new FileCopyRunMemory(path); var b = new FileCopyRunMemory(path);
            a.Save("p|u|i|one", new SavedRun("r-one"));
            b.Save("p|u|i|two", new SavedRun("r-two"));
            File.WriteAllText(Directory.GetFiles(path, "*.json").First(f => File.ReadAllText(f).Contains("r-two")), "garbage");
            Assert.Equal("r-one", a.Load("p|u|i|one")!.RunId);
            Assert.Throws<CopyNotesUnreadableException>(() => a.Load("p|u|i|two"));
            Assert.Empty(Directory.GetFiles(path, "*.tmp"));
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Fact]
    public void A_second_holder_of_a_layer_gets_nothing_until_the_first_lets_go_in_memory_and_in_files()
    {
        var dir = TempDir();
        try
        {
            foreach (ICopyRunMemory first in new ICopyRunMemory[] { new InMemoryCopyRunMemory(), new FileCopyRunMemory(CopyRunMemoryPath.For(dir)) })
            {
                var second = first is FileCopyRunMemory ? new FileCopyRunMemory(CopyRunMemoryPath.For(dir)) : first;
                var h = first.TryLock(Key);
                Assert.NotNull(h);
                Assert.Null(second.TryLock(Key));
                // Every lock taken is let go, so a lock file is never left open (Windows cannot delete a folder with one open).
                using (var other = second.TryLock("other layer")) Assert.NotNull(other);
                h!.Dispose();
                using var again = second.TryLock(Key);
                Assert.NotNull(again);
            }
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Fact]
    public async Task A_second_window_on_the_same_layer_says_so_and_does_nothing()
    {
        var p = new Portal(); var rig = new Rig(p);
        CopyAlreadyRunningException? second = null;
        rig.UploadHook = async () =>
        {
            var before = p.Order.Count;
            second = await Assert.ThrowsAsync<CopyAlreadyRunningException>(() => new Rig(p, rig.Memory).Runner().RunAsync(Req()));
            Assert.Equal(before, p.Order.Count);
        };
        await rig.Runner().RunAsync(Req());
        Assert.Equal("This layer is already being copied in another window.", second!.Message);
        // After the first window is done the layer is free again.
        using var free = rig.Memory.TryLock(Key);
        Assert.NotNull(free);
    }

    [Fact]
    public async Task A_lost_notes_file_with_the_layer_in_copying_says_so_and_names_who_and_when()
    {
        var p = new Portal { State = "copying", Run = "mine-but-lost" };
        var ex = await Assert.ThrowsAsync<CopyNoRecordException>(() => new Rig(p).Runner().RunAsync(Req()));
        Assert.Equal("sam", ex.ByName);
        Assert.Equal("2026-12-24T10:00:00Z", ex.At);
        Assert.StartsWith("A copy was started earlier and this computer has no record of it", ex.Message);
    }

    [Fact]
    public async Task Another_account_on_the_same_computer_never_picks_up_a_run_and_a_portal_spelling_does_not_matter()
    {
        var p = new Portal(); var rig = new Rig(p);
        await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req(), null, (r, j, c) => throw new IOException("power")));
        var other = new Rig(p, rig.Memory) { User = "u2" };
        await Assert.ThrowsAsync<CopyNoRecordException>(() => other.Runner().RunAsync(Req()));
        Assert.Equal(CopyRunner.NormalizePortal("https://Portal.Test/"), CopyRunner.NormalizePortal("https://portal.test"));
        Assert.NotEqual(CopyRunner.NormalizePortal("https://portal.test"), CopyRunner.NormalizePortal("https://other.test"));
    }

    // ===== the export's own facts travel with the run =====

    [Fact]
    public async Task The_runs_own_export_facts_are_saved_before_the_first_request()
    {
        var p = new Portal { FailOnce = "step:copying" }; var rig = new Rig(p);
        await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req()));
        var saved = rig.Memory.Load(Key)!;
        Assert.Equal(Point, saved.SourcePoint);
        Assert.Equal(10, saved.SourceCount);
        Assert.Equal(Sha, saved.Sha256);
    }

    [Fact]
    public async Task The_same_export_after_a_crash_records_the_saved_point_and_count_not_the_new_ones()
    {
        var p = new Portal(); var rig = new Rig(p);
        await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req(), null, (r, j, c) => throw new IOException("power")));
        // The caller asks again with a later point (and a different count), but the file is the same bytes.
        var r = await rig.Runner().RunAsync(Req(11, "SDE state 4800"));
        Assert.True(r.ContinuedEarlierExport);
        Assert.Equal(Point, JsonDocument.Parse(p.CopiedBody!).RootElement.GetProperty("sourcePoint").GetString());
        Assert.Single(p.Jobs);
    }

    [Fact]
    public async Task A_new_export_in_the_same_run_never_adopts_the_old_job_or_staged_file()
    {
        var p = new Portal(); var rig = new Rig(p);
        await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req(), null, (r, j, c) => throw new IOException("power")));
        var runBefore = p.Run;
        var r = await rig.Runner().RunAsync(Req(10, "SDE state 4800", Sha2));
        Assert.False(r.ContinuedEarlierExport);
        Assert.Equal(runBefore, r.RunId);
        Assert.Equal(2, p.Jobs.Count);
        Assert.Equal(2, rig.Uploads);
        Assert.Equal("stg-2", p.Jobs[1].Staging);
        Assert.Equal("SDE state 4800", JsonDocument.Parse(p.CopiedBody!).RootElement.GetProperty("sourcePoint").GetString());
        Assert.Equal(1, Steps(p).Count(s => s == "step:copying"));
    }

    [Fact]
    public async Task A_crash_after_switching_to_a_new_export_never_goes_back_to_the_old_job()
    {
        var p = new Portal(); var rig = new Rig(p);
        await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req(), null, (r, j, c) => throw new IOException("power")));
        p.FailOnce = "copy";
        await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req(10, "SDE state 4800", Sha2)));
        Assert.Single(p.Jobs); // the new copy request never landed
        var r = await rig.Runner().RunAsync(Req(10, "SDE state 4800", Sha2));
        Assert.Equal(2, p.Jobs.Count);
        Assert.Equal("j2", r.JobId);
    }

    [Fact]
    public async Task After_a_count_mismatch_starting_the_copy_again_is_possible_and_makes_a_new_job_in_the_same_run()
    {
        var p = new Portal { Inserted = 7 }; var rig = new Rig(p);
        var ex = await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req()));
        Assert.Contains("until the export is fixed", ex.Message);
        Assert.True(ex.CountsDisagree);
        // Without starting over, the same finished job is found again and fails the same way.
        await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req()));
        Assert.Single(p.Jobs);
        p.Inserted = 10;
        var r = await rig.Runner().RunAsync(Req() with { StartOver = true });
        Assert.Equal(ex.RunId, r.RunId);
        Assert.Equal(2, p.Jobs.Count);
        Assert.Equal("copied", p.State);
    }

    [Fact]
    public async Task The_file_is_hashed_by_the_runner_when_the_caller_has_no_hash()
    {
        var dir = TempDir(); Directory.CreateDirectory(dir);
        try
        {
            var file = Path.Combine(dir, "x.gdb.zip"); File.WriteAllText(file, "abc");
            var p = new Portal(); var rig = new Rig(p);
            await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req() with { FilePath = file, FileSha256 = null }, null, (r, j, c) => throw new IOException("power")));
            Assert.Equal("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", rig.Memory.Load(Key)!.Sha256);
        }
        finally { Directory.Delete(dir, true); }
    }

    [Fact]
    public async Task A_notes_folder_that_cannot_be_written_says_so_and_is_not_called_another_window()
    {
        var dir = TempDir(); Directory.CreateDirectory(dir);
        var blocked = Path.Combine(dir, "copyruns");
        File.WriteAllText(blocked, "a file where the folder should be");
        try
        {
            var mem = new FileCopyRunMemory(blocked);
            var ex = Assert.Throws<CopyNotesFolderException>(() => mem.TryLock(Key));
            Assert.Contains(blocked, ex.Message);
            Assert.DoesNotContain("another window", ex.Message);
            Assert.Throws<CopyNotesFolderException>(() => mem.Save(Key, new SavedRun("r")));
            var p = new Portal();
            await Assert.ThrowsAsync<CopyNotesFolderException>(() => new Rig(p, mem).Runner().RunAsync(Req()));
            Assert.Empty(p.Order);
        }
        finally { Directory.Delete(dir, true); }
    }

    // ====================================================================================================
    // MoveStart: the gate, the screen's rules and the sizes all come before the runner, and a refusal leaves no trace.
    // ====================================================================================================

    private static CopyScreenInputs ReadyScreen()
    {
        var screen = new CheckScreen();
        screen.Show(new CheckResult { Layer = "Parcels", Findings = new[] { new Finding("count", Severity.Info, "1 feature", "") }, Complete = true });
        return new CopyScreenInputs("Parcels", null, screen.Snapshot(), false);
    }

    private static Func<CancellationToken, Task<SizeFacts>> Sizes(SizeFacts f) => _ => Task.FromResult(f);
    private static readonly SizeFacts RoomyFacts = new(1L << 30, 0, 5L << 30, 100L << 30, QuotaFacts.Free(50L << 30));

    private static async Task AssertNothingHappened(Rig rig, Portal p)
    {
        Assert.Equal(0, rig.Uploads);
        Assert.Empty(Steps(p));
        await Task.CompletedTask;
    }

    [Fact]
    public async Task Start_with_the_gate_off_reads_no_size_and_touches_nothing()
    {
        var p = new Portal(); var rig = new Rig(p); var read = 0;
        await Assert.ThrowsAsync<MoveNotEnabledException>(() => MoveStart.StartAsync(new MoveGate(), rig.Runner(), ReadyScreen(), Req(),
            _ => { read++; return Task.FromResult(RoomyFacts); }));
        Assert.Equal(0, read);
        await AssertNothingHappened(rig, p);
    }

    [Fact]
    public async Task Start_refuses_when_the_screen_says_no_before_any_size_is_read()
    {
        var p = new Portal(); var rig = new Rig(p); var read = 0;
        var notChecked = new CopyScreenInputs("Parcels", null, null, false);
        await Assert.ThrowsAsync<CopyNotAllowedException>(() => MoveStart.StartAsync(new MoveGate(() => true), rig.Runner(), notChecked, Req(),
            _ => { read++; return Task.FromResult(RoomyFacts); }));
        Assert.Equal(0, read);
        await AssertNothingHappened(rig, p);
    }

    public static IEnumerable<object[]> ShortOrUnreadSizes() => new[]
    {
        new object[] { RoomyFacts with { FreeDiskBytes = null } },
        new object[] { RoomyFacts with { Quota = QuotaFacts.Unread } },
        new object[] { RoomyFacts with { UploadLimitBytes = null } },
        new object[] { RoomyFacts with { ExportBytes = null } },
        new object[] { RoomyFacts with { FreeDiskBytes = 1 << 20 } },
        new object[] { RoomyFacts with { Quota = QuotaFacts.Free(1 << 20) } },
    };

    [Theory]
    [MemberData(nameof(ShortOrUnreadSizes))]
    public async Task Start_refuses_when_any_size_is_short_or_was_not_read_and_nothing_is_read_sent_or_recorded(SizeFacts sizes)
    {
        var p = new Portal(); var rig = new Rig(p);
        var ex = await Assert.ThrowsAsync<MoveSizesException>(() => MoveStart.StartAsync(new MoveGate(() => true), rig.Runner(), ReadyScreen(), Req(), Sizes(sizes)));
        Assert.Contains("nothing in your source was changed", ex.Message);
        await AssertNothingHappened(rig, p);
    }

    [Fact]
    public async Task A_second_check_that_fails_also_leaves_nothing_and_runs_after_the_sizes()
    {
        var p = new Portal(); var rig = new Rig(p); var order = new List<string>();
        var ex = await Assert.ThrowsAsync<InvalidOperationException>(() => MoveStart.StartAsync(new MoveGate(() => true), rig.Runner(), ReadyScreen(), Req(),
            _ => { order.Add("sizes"); return Task.FromResult(RoomyFacts); }, beforeCopy: _ => { order.Add("photos"); throw new InvalidOperationException("a file is too big"); }));
        Assert.Equal(new[] { "sizes", "photos" }, order);
        await AssertNothingHappened(rig, p);
    }

    [Fact]
    public async Task A_refusal_comes_back_as_a_faulted_task_not_a_throw_at_the_call()
    {
        var p = new Portal(); var rig = new Rig(p);
        Task<CopyRunResult>? t = null;
        var ex = Record.Exception((Action)(() => t = MoveStart.StartAsync(new MoveGate(), rig.Runner(), ReadyScreen(), Req(), Sizes(RoomyFacts))));
        Assert.Null(ex);
        await Assert.ThrowsAsync<MoveNotEnabledException>(() => t!);
    }

    [Fact]
    public async Task Start_treats_a_size_read_that_fails_as_not_read()
    {
        var p = new Portal(); var rig = new Rig(p);
        await Assert.ThrowsAsync<MoveSizesException>(() => MoveStart.StartAsync(new MoveGate(() => true), rig.Runner(), ReadyScreen(), Req(),
            _ => throw new IOException("drive gone")));
        await AssertNothingHappened(rig, p);
    }

    [Fact]
    public async Task Start_with_room_and_a_ready_check_runs_the_copy_in_order()
    {
        var p = new Portal(); var rig = new Rig(p);
        var r = await MoveStart.StartAsync(new MoveGate(() => true), rig.Runner(), ReadyScreen(), Req(), Sizes(RoomyFacts));
        Assert.Equal(Full, Steps(p));
        Assert.Equal(10, r.Inserted);
    }

    [Fact]
    public void A_size_stop_is_explained_in_plain_words()
    {
        var m = CopyScreen.Explain(new MoveSizesException(new[] { new SizeFinding("disk-unread", true, "The free space on this computer has not been read.") }));
        Assert.Equal(MessageKind.Error, m.Kind);
        Assert.Contains("Nothing was copied", m.Text);
        Assert.NotNull(m.NextStep);
    }
}
