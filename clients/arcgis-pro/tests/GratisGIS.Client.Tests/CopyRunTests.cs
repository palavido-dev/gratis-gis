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
            }, Memory, "https://portal.test", TimeSpan.Zero);
        }
    }

    private static CopyRunRequest Req(long count = 10, string point = Point) => new(Item, "main", "layer.gdb.zip", "Parcels", "GlobalID", count, point);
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
        Assert.Null(rig.Memory.Load("https://portal.test|item-1|main"));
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
    public async Task Nobody_carries_on_with_an_unfinished_run_this_computer_did_not_begin()
    {
        var p = new Portal { State = "copying", Run = "theirs" };
        var ex = await Assert.ThrowsAsync<MoveForeignRunException>(() => new Rig(p).Runner().RunAsync(Req()));
        Assert.Contains("sam", ex.Message);
        Assert.Empty(p.Order);
        var rig = new Rig(p);
        rig.Memory.Save("https://portal.test|item-1|main", new SavedRun("not-theirs"));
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
        Assert.Equal(ex.RunId, rig.Memory.Load("https://portal.test|item-1|main")!.RunId);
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
        var ex1 = await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req(), null, (run, ct) => throw new InvalidOperationException("photo 3 failed")));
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
        await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req(), null, (run, ct) => throw new IOException("power")));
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
        await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req(), null, (run, ct) => throw new IOException("power")));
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
        rig.Memory.Save("https://portal.test|item-1|main", new SavedRun(p.Run!, false, null, "stg-1", 10, "j1"));
        var before = p.Order.Count;
        var r = await rig.Runner().RunAsync(Req());
        Assert.True(r.Resumed);
        Assert.Equal(before, p.Order.Count);
        Assert.Null(rig.Memory.Load("https://portal.test|item-1|main"));
    }

    [Fact]
    public async Task A_saved_file_the_portal_no_longer_has_is_sent_again()
    {
        var p = new Portal { FailOnce = "copy" }; var rig = new Rig(p);
        await Assert.ThrowsAsync<CopyInterruptedException>(() => rig.Runner().RunAsync(Req()));
        var c = rig.Memory.Load("https://portal.test|item-1|main")!;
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
        var runner = new CopyRunner(cl, new MoveApi(cl), new CopyJobs(cl, NoWait), (path, prog, ct) => { rig.Uploads++; return Task.FromResult(new StageResult("stg-2", new[] { new ProbeLayer("Parcels", null, Array.Empty<ProbeField>(), 10) })); }, rig.Memory, "https://portal.test", TimeSpan.Zero);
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
        var r = await rig.Runner().RunAsync(Req(), null, (run, ct) => { p.Order.Add("photos"); return Task.CompletedTask; });
        Assert.Equal(new[] { "step:copying", "upload", "copy", "photos", "step:copied" }, Steps(p));
        Assert.Equal("The data is in. Updating the layer's details didn't finish.", r.Warning);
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
    public void The_memory_file_keeps_a_run_and_survives_a_damaged_file()
    {
        var dir = Path.Combine(Path.GetTempPath(), "gg-" + Guid.NewGuid());
        var path = CopyRunMemoryPath.For(dir);
        var m = new FileCopyRunMemory(path);
        m.Save("k", new SavedRun("r1", true, "r0", "stg", 5, "j1"));
        Assert.Equal(new SavedRun("r1", true, "r0", "stg", 5, "j1"), new FileCopyRunMemory(path).Load("k"));
        File.WriteAllText(path, "{ not json");
        Assert.Null(m.Load("k"));
        m.Clear("k");
        Directory.Delete(dir, true);
    }
}
