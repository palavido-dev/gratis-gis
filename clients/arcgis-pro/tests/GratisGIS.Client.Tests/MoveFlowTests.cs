// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class MoveFlowTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "mf-" + Guid.NewGuid().ToString("N"));
    public MoveFlowTests() => Directory.CreateDirectory(_root);
    public void Dispose() { try { Directory.Delete(_root, true); } catch { } }

    private SourceExportResult Made(string tag)
    {
        var w = Path.Combine(_root, "gratisgis-move-" + tag); Directory.CreateDirectory(w);
        return new SourceExportResult(Path.Combine(w, "x.zip"), w, "Parcels", 7, "utc:now");
    }

    private static readonly MoveTargetLayer Target = new("item1", "parcels", "Parcels");
    private static CopyRunResult Copy() => new("run1", "job1", false, null, 7, false);

    private static CopyScreenInputs Ready()
    {
        var screen = new CheckScreen();
        screen.Show(new CheckResult { Layer = "Parcels", Findings = new[] { new Finding("count", Severity.Info, "1 feature", "") }, Complete = true });
        return new CopyScreenInputs("Parcels", null, screen.Snapshot(), false);
    }

    private static CopyScreenInputs NotReady => new("Parcels", null, null, false);

    private sealed class Rig
    {
        public List<string> Calls = new();
        public bool StartThrows;
        public Func<CancellationToken, Task<SourceExportResult>> Schema(MoveFlowTests t) => _ => { Calls.Add("schema"); return Task.FromResult(t.Made("s")); };
        public Func<SourceExportResult, CancellationToken, Task<MoveTargetLayer>> Create => (_, _) => { Calls.Add("target"); return Task.FromResult(Target); };
        public Func<CancellationToken, Task<SourceExportResult>> All(MoveFlowTests t) => _ => { Calls.Add("all"); return Task.FromResult(t.Made("a")); };
        public Func<MoveTargetLayer, SourceExportResult, CancellationToken, Task<CopyRunResult>> Start => (_, _, _) =>
        { Calls.Add("start"); if (StartThrows) throw new InvalidOperationException("the portal said no"); return Task.FromResult(Copy()); };
    }

    [Fact]
    public async Task Gate_off_makes_and_exports_nothing()
    {
        var r = new Rig();
        await Assert.ThrowsAsync<MoveNotEnabledException>(() => MoveFlow.RunAsync(new MoveGate(), NotReady, r.Schema(this), r.Create, r.All(this), r.Start));
        Assert.Empty(r.Calls);
    }

    [Fact]
    public async Task A_screen_that_says_no_makes_and_exports_nothing()
    {
        var r = new Rig();
        await Assert.ThrowsAsync<CopyNotAllowedException>(() => MoveFlow.RunAsync(new MoveGate(() => true), NotReady, r.Schema(this), r.Create, r.All(this), r.Start));
        Assert.Empty(r.Calls);
    }

    private static readonly MoveGate On = new(() => true);

    [Fact]
    public async Task Runs_in_order_and_removes_both_export_folders()
    {
        var r = new Rig();
        var res = await MoveFlow.RunAsync(On, Ready(), r.Schema(this), r.Create, r.All(this), r.Start);
        Assert.Equal(new[] { "schema", "target", "all", "start" }, r.Calls);
        Assert.Equal("item1", res.Target.ItemId);
        Assert.Equal(7, res.Rows);
        Assert.Empty(Directory.GetDirectories(_root));
    }

    [Fact]
    public async Task An_existing_layer_is_reused_and_no_schema_is_exported()
    {
        var r = new Rig();
        await MoveFlow.RunAsync(On, Ready(), r.Schema(this), r.Create, r.All(this), r.Start, Target);
        Assert.Equal(new[] { "all", "start" }, r.Calls);
    }

    [Fact]
    public async Task A_failure_after_the_layer_was_made_carries_the_layer_and_cleans_up()
    {
        var r = new Rig { StartThrows = true };
        var ex = await Assert.ThrowsAsync<MoveFlowException>(() => MoveFlow.RunAsync(On, Ready(), r.Schema(this), r.Create, r.All(this), r.Start));
        Assert.Equal("item1", ex.Target.ItemId);
        Assert.Contains("portal said no", ex.Message);
        Assert.Empty(Directory.GetDirectories(_root));
    }

    [Fact]
    public async Task A_failed_layer_make_cleans_the_schema_folder_and_exports_nothing_more()
    {
        var r = new Rig();
        await Assert.ThrowsAsync<MoveTargetException>(() => MoveFlow.RunAsync(On, Ready(), r.Schema(this),
            (_, _) => { r.Calls.Add("target"); throw new MoveTargetException("no"); }, r.All(this), r.Start));
        Assert.Equal(new[] { "schema", "target" }, r.Calls);
        Assert.Empty(Directory.GetDirectories(_root));
    }

    [Fact]
    public async Task A_failed_full_export_after_the_layer_exists_carries_the_layer()
    {
        var r = new Rig();
        var ex = await Assert.ThrowsAsync<MoveFlowException>(() => MoveFlow.RunAsync(On, Ready(), r.Schema(this), r.Create,
            _ => throw new SourceExportException("no room"), r.Start));
        Assert.Equal("item1", ex.Target.ItemId);
        Assert.DoesNotContain("start", r.Calls);
    }

    [Fact]
    public void Explain_names_the_reason_and_says_the_layer_stays()
    {
        var m = CopyScreen.Explain(new MoveFlowException(Target, new SourceExportException("The drive is full.")));
        Assert.Equal(MessageKind.Error, m.Kind);
        Assert.Contains("drive is full", m.Text);
        Assert.Contains("\"Parcels\" stays", m.NextStep);
        Assert.Equal(MessageKind.Info, CopyScreen.Explain(new MoveFlowException(Target, new OperationCanceledException("x"))).Kind);
        Assert.Contains("Nothing was copied", CopyScreen.Explain(new MoveTargetException("no")).NextStep);
    }

    [Fact]
    public async Task A_pre_check_that_refuses_exports_and_makes_nothing()
    {
        var r = new Rig();
        await Assert.ThrowsAsync<MoveSizesException>(() => MoveFlow.RunAsync(On, Ready(), r.Schema(this), r.Create, r.All(this), r.Start, null, default,
            _ => throw new MoveSizesException(new[] { new SizeFinding("quota-short", true, "Not enough storage.") })));
        Assert.Empty(r.Calls);
    }

    [Fact]
    public async Task The_pre_check_runs_after_the_gate_and_screen_rules()
    {
        var ran = false;
        var r = new Rig();
        await Assert.ThrowsAsync<MoveNotEnabledException>(() => MoveFlow.RunAsync(new MoveGate(), Ready(), r.Schema(this), r.Create, r.All(this), r.Start, null, default, _ => { ran = true; return Task.CompletedTask; }));
        Assert.False(ran);
    }
}
