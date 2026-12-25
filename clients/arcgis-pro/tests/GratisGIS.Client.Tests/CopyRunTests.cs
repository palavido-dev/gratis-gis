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

    private static PortalClient C(FakeHandler h) => new(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k"));
    private static Task NoWait(TimeSpan d, CancellationToken ct) => Task.CompletedTask;

    /// <summary>A portal that keeps the move state and the layer facts the way the real one answers.</summary>
    private sealed class Portal
    {
        public string? State; public string? Run; public bool RepeatAllowed; public string? RepeatReason;
        public string JobStatus = "succeeded"; public string? JobWarning; public string? JobError;
        public readonly List<string> Order = new();
        public string? CopyBody;

        public FakeHandler Handler()
        {
            var h = new FakeHandler();
            // Later routes win, and the move-state URLs also contain the item URL, so this one goes first.
            h.On(HttpMethod.Get, "/items/" + Item, _ => FakeHandler.Json(FactsJson()));
            h.On(HttpMethod.Get, "/move-state", _ => FakeHandler.Json(StateJson()));
            h.On(HttpMethod.Post, "/move-state", req =>
            {
                var b = JsonDocument.Parse(req.Content!.ReadAsStringAsync().Result).RootElement;
                var to = b.GetProperty("state").GetString()!;
                Order.Add("step:" + to);
                if (to == "copying") Run = State == "copied" || State == "verified" ? "server-run-2" : b.GetProperty("runId").GetString();
                State = to;
                return FakeHandler.Json(StateJson());
            });
            h.On(HttpMethod.Post, "/import-jobs", req =>
            {
                Order.Add("copy");
                CopyBody = req.Content!.ReadAsStringAsync().Result;
                return FakeHandler.Json(JobJson());
            });
            h.On(HttpMethod.Get, "/import-jobs/j1", _ => FakeHandler.Json(JobJson()));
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
                ? """{"moveState":null,"incomplete":false,"next":["copying"]}"""
                : $$"""{"moveState":{"state":"{{State}}","runId":"{{Run}}","history":[{"state":"copying","at":"2026-12-24T10:00:00Z","byName":"sam"}]},"incomplete":{{(State == "copying" ? "true" : "false")}},"next":[]}""";

        private string JobJson() =>
            $$"""{"id":"j1","status":"{{JobStatus}}","totalFeatures":10,"processedFeatures":10,"errorMessage":{{JsonSerializer.Serialize(JobError)}},"warning":{{JsonSerializer.Serialize(JobWarning)}}}""";
    }

    private static (CopyRunner Runner, List<string> Order) Runner(Portal p, Func<Task<StageResult>>? upload = null)
    {
        var h = p.Handler();
        var c = C(h);
        var runner = new CopyRunner(new MoveApi(c), new CopyJobs(c, NoWait),
            async (path, prog, ct) => { p.Order.Add("upload"); return upload is null ? new StageResult("stg-1", Array.Empty<ProbeLayer>()) : await upload(); }, TimeSpan.Zero);
        return (runner, p.Order);
    }

    private static CopyRunRequest Req() => new(Item, "main", "layer.gdb.zip", "Parcels", "GlobalID");

    [Fact]
    public async Task A_first_copy_goes_in_order_and_ends_as_copied()
    {
        var p = new Portal();
        var (runner, order) = Runner(p);
        var r = await runner.RunAsync(Req());
        Assert.Equal(new[] { "step:copying", "upload", "copy", "step:copied" }, order);
        Assert.False(r.WasRepeat);
        Assert.Equal("j1", r.JobId);
        Assert.Equal("copied", p.State);
        var body = JsonDocument.Parse(p.CopyBody!).RootElement;
        Assert.Equal(r.RunId, body.GetProperty("runId").GetString());
        Assert.True(body.GetProperty("replaceOnlyIfUnedited").GetBoolean());
    }

    [Fact]
    public async Task A_repeat_is_refused_unless_the_portal_says_it_is_allowed()
    {
        var p = new Portal { State = "copied", Run = "run-1", RepeatAllowed = false, RepeatReason = "A phone has read this layer." };
        var (runner, order) = Runner(p);
        var ex = await Assert.ThrowsAsync<CopyNotAllowedException>(() => runner.RunAsync(Req()));
        Assert.Equal("A phone has read this layer.", ex.Message);
        Assert.Empty(order);
    }

    [Fact]
    public async Task A_repeat_names_the_current_run_and_takes_the_new_run_the_portal_makes()
    {
        var p = new Portal { State = "verified", Run = "run-1", RepeatAllowed = true };
        var (runner, order) = Runner(p);
        var r = await runner.RunAsync(Req());
        Assert.True(r.WasRepeat);
        Assert.Equal("server-run-2", r.RunId);
        Assert.Equal(new[] { "step:copying", "upload", "copy", "step:copied" }, order);
    }

    [Fact]
    public async Task Nobody_carries_on_with_someone_elses_unfinished_run()
    {
        var p = new Portal { State = "copying", Run = "theirs" };
        var (runner, order) = Runner(p);
        var ex = await Assert.ThrowsAsync<MoveForeignRunException>(() => runner.RunAsync(Req()));
        Assert.Contains("sam", ex.Message);
        Assert.Empty(order);
        await Assert.ThrowsAsync<MoveForeignRunException>(() => Runner(new Portal { State = "copying", Run = "theirs" }).Runner.RunAsync(Req() with { ResumeRunId = "not-theirs" }));
    }

    [Fact]
    public async Task An_interrupted_run_is_continued_with_its_own_run_id_and_does_not_begin_again()
    {
        var p = new Portal { State = "copying", Run = "mine" };
        var (runner, order) = Runner(p);
        var r = await runner.RunAsync(Req() with { ResumeRunId = "mine" });
        Assert.Equal("mine", r.RunId);
        Assert.Equal(new[] { "upload", "copy", "step:copied" }, order);
    }

    [Fact]
    public async Task A_failed_copy_leaves_the_run_open_with_its_id_and_never_records_copied()
    {
        var p = new Portal { JobStatus = "failed", JobError = "Nothing was replaced." };
        var (runner, order) = Runner(p);
        var ex = await Assert.ThrowsAsync<CopyInterruptedException>(() => runner.RunAsync(Req()));
        Assert.Equal("Nothing was replaced.", ex.Message);
        Assert.False(string.IsNullOrEmpty(ex.RunId));
        Assert.Equal("copying", p.State);
        Assert.DoesNotContain("step:copied", order);
    }

    [Fact]
    public async Task The_photos_step_runs_after_the_rows_and_before_copied_and_the_warning_is_passed_on()
    {
        var p = new Portal { JobWarning = "The data is in. Updating the layer's details didn't finish." };
        var (runner, order) = Runner(p);
        var r = await runner.RunAsync(Req(), null, (run, ct) => { order.Add("photos"); return Task.CompletedTask; });
        Assert.Equal(new[] { "step:copying", "upload", "copy", "photos", "step:copied" }, order);
        Assert.Equal("The data is in. Updating the layer's details didn't finish.", r.Warning);
    }

    [Fact]
    public async Task A_layer_that_was_switched_cannot_be_copied_again_from_there()
    {
        var p = new Portal { State = "switched", Run = "r" };
        var (runner, _) = Runner(p);
        await Assert.ThrowsAsync<CopyNotAllowedException>(() => runner.RunAsync(Req()));
    }
}
