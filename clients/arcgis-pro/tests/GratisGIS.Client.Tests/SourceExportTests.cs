// SPDX-License-Identifier: AGPL-3.0-or-later
using System.IO.Compression;
using GratisGIS.Client.Auth;
using GratisGIS.Client.Move;
using GratisGIS.Client.Publish;
using Xunit;

namespace GratisGIS.Client.Tests;

public class SourceExportTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "sx-" + Guid.NewGuid().ToString("N"));
    public SourceExportTests() => Directory.CreateDirectory(_root);
    public void Dispose() { try { Directory.Delete(_root, true); } catch { } }

    private sealed class Fake : ISourceExporter
    {
        public List<string> Calls = new();
        public string Point = "2027-01-02T00:00:00Z";
        public Queue<long?> Counts = new(new long?[] { 10, 10 });
        public long? Exported = 10;
        public bool Throws, NoGdb, PointThrows;
        public Task<string> ReadSourcePointAsync(CancellationToken ct) { Calls.Add("point"); if (PointThrows) throw new InvalidOperationException("no"); return Task.FromResult(Point); }
        public Task<long?> CountSourceAsync(CancellationToken ct) { Calls.Add("count"); return Task.FromResult(Counts.Count > 0 ? Counts.Dequeue() : null); }
        public Task ExportAsync(string gdb, string name, IProgress<(double, string)>? p, CancellationToken ct)
        {
            Calls.Add("export");
            if (Throws) throw new InvalidOperationException("tool failed");
            if (!NoGdb) { Directory.CreateDirectory(gdb); File.WriteAllText(Path.Combine(gdb, "a00000001.gdbtable"), "x"); }
            return Task.CompletedTask;
        }
        public Task<long?> CountExportedAsync(string gdb, string name, CancellationToken ct) { Calls.Add("countExport"); return Task.FromResult(Exported); }
    }

    private Task<SourceExportResult> Run(Fake f, long? est = 100, Func<string, long?>? free = null, string name = "Parcels") =>
        SourceExport.RunAsync(f, _root, name, est, free ?? (_ => 1_000_000));

    [Fact]
    public async Task Order_is_point_then_count_export_count_count()
    {
        var f = new Fake();
        var r = await Run(f);
        Assert.Equal(new[] { "point", "count", "export", "countExport", "count" }, f.Calls);
        Assert.Equal(10, r.Rows);
        Assert.Equal("2027-01-02T00:00:00Z", r.SourcePoint);
        using var z = ZipFile.OpenRead(r.ZipPath);
        Assert.Contains(z.Entries, e => e.FullName.StartsWith("Parcels.gdb/"));
        SourceExport.Clean(r.WorkFolder);
        Assert.False(Directory.Exists(r.WorkFolder));
    }

    [Theory]
    [InlineData(null, 1_000_000L)]
    [InlineData(100L, null)]
    [InlineData(100L, 150L)]
    public async Task Room_unknown_or_short_refuses_before_anything_is_read(long? est, long? free)
    {
        var f = new Fake();
        await Assert.ThrowsAsync<SourceExportException>(() => Run(f, est, _ => free));
        Assert.Empty(f.Calls);
        Assert.Empty(Directory.GetDirectories(_root));
    }

    [Fact]
    public async Task Free_space_read_that_throws_refuses()
    {
        var f = new Fake();
        await Assert.ThrowsAsync<SourceExportException>(() => Run(f, 100, _ => throw new IOException()));
        Assert.Empty(f.Calls);
    }

    [Theory]
    [InlineData("")]
    [InlineData("1abc")]
    [InlineData("a b")]
    [InlineData("a;drop")]
    public async Task Bad_class_name_refuses(string n)
    {
        var f = new Fake();
        await Assert.ThrowsAsync<SourceExportException>(() => Run(f, 100, null, n));
        Assert.Empty(f.Calls);
    }

    [Fact]
    public async Task Point_that_cannot_be_read_stops_before_reading_rows()
    {
        var f = new Fake { PointThrows = true };
        await Assert.ThrowsAsync<SourceExportException>(() => Run(f));
        Assert.Equal(new[] { "point" }, f.Calls);
        Assert.Empty(Directory.GetDirectories(_root));
    }

    [Fact]
    public async Task Blank_point_stops()
    {
        var f = new Fake { Point = " " };
        await Assert.ThrowsAsync<SourceExportException>(() => Run(f));
    }

    [Fact]
    public async Task Source_count_unreadable_stops_before_export()
    {
        var f = new Fake { Counts = new(new long?[] { null }) };
        await Assert.ThrowsAsync<SourceExportException>(() => Run(f));
        Assert.DoesNotContain("export", f.Calls);
    }

    [Fact]
    public async Task Export_tool_failure_cleans_up()
    {
        var f = new Fake { Throws = true };
        var ex = await Assert.ThrowsAsync<SourceExportException>(() => Run(f));
        Assert.Contains("tool failed", ex.Message);
        Assert.Empty(Directory.GetDirectories(_root));
    }

    [Fact]
    public async Task Missing_geodatabase_stops()
    {
        await Assert.ThrowsAsync<SourceExportException>(() => Run(new Fake { NoGdb = true }));
        Assert.Empty(Directory.GetDirectories(_root));
    }

    [Theory]
    [InlineData(9L)]
    [InlineData(11L)]
    [InlineData(null)]
    public async Task Exported_count_must_equal_source(long? exported)
    {
        await Assert.ThrowsAsync<SourceExportException>(() => Run(new Fake { Exported = exported }));
        Assert.Empty(Directory.GetDirectories(_root));
    }

    [Fact]
    public async Task Source_changed_during_export_stops()
    {
        var f = new Fake { Counts = new(new long?[] { 10, 11 }) };
        var ex = await Assert.ThrowsAsync<SourceExportException>(() => Run(f));
        Assert.Contains("changed while", ex.Message);
        Assert.Empty(Directory.GetDirectories(_root));
    }

    [Fact]
    public async Task Cancel_cleans_up()
    {
        using var cts = new CancellationTokenSource(); cts.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => SourceExport.RunAsync(new Fake(), _root, "P", 1, _ => 1_000, null, cts.Token));
        Assert.Empty(Directory.GetDirectories(_root));
    }

    [Fact]
    public void Clean_leaves_a_folder_it_did_not_make()
    {
        var other = Path.Combine(_root, "keep"); Directory.CreateDirectory(other);
        SourceExport.Clean(other);
        Assert.True(Directory.Exists(other));
    }
}

public class MoveTargetTests
{
    private static readonly FieldDefinition[] Defs = { new("Owner", "Owner name", FieldKind.Text, 40, 0, 0, false) };

    private static (FakeHandler, PortalClient) Setup(string stage)
    {
        var h = new FakeHandler()
            .On(HttpMethod.Post, "/ingest/stage", stage)
            .On(HttpMethod.Post, "/api/items", """{"id":"item9","type":"data_layer","title":"Parcels","access":"private"}""");
        return (h, new PortalClient(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("ggk_abc")));
    }

    private static string Zip()
    {
        var p = Path.Combine(Path.GetTempPath(), $"mt-{Guid.NewGuid():N}.gdb.zip");
        File.WriteAllText(p, "x");
        return p;
    }

    private const string OneLayer = """{"stagingId":"s1","layers":[{"name":"Parcels","geometryType":"polygon","fields":[{"name":"Owner","type":"string"}],"featureCount":0}]}""";

    [Fact]
    public async Task Creates_a_private_empty_item_and_never_starts_an_import()
    {
        var (h, c) = Setup(OneLayer);
        var f = Zip();
        try
        {
            var t = await MoveTarget.CreateAsync(c, f, "Parcels", " Parcels ", Defs);
            Assert.Equal("item9", t.ItemId);
            Assert.Equal("parcels", t.LayerId);
            Assert.DoesNotContain(h.Calls, x => x.Url.Contains("import-jobs"));
            Assert.Contains(h.Calls, x => x.Url.EndsWith("/api/items") && x.Body.Contains("\"access\":\"private\""));
        }
        finally { File.Delete(f); }
    }

    [Theory]
    [InlineData("""{"stagingId":"s1","layers":[]}""")]
    [InlineData("""{"stagingId":"s1","layers":[{"name":"Other","geometryType":"point","fields":[],"featureCount":0}]}""")]
    [InlineData("""{"stagingId":"s1","layers":[{"name":"Parcels","geometryType":"point","fields":[],"featureCount":0},{"name":"Extra","geometryType":"point","fields":[],"featureCount":0}]}""")]
    public async Task Anything_but_exactly_the_exported_layer_creates_nothing(string stage)
    {
        var (h, c) = Setup(stage);
        var f = Zip();
        try
        {
            await Assert.ThrowsAsync<MoveTargetException>(() => MoveTarget.CreateAsync(c, f, "Parcels", "Parcels", Defs));
            Assert.DoesNotContain(h.Calls, x => x.Url.EndsWith("/api/items"));
        }
        finally { File.Delete(f); }
    }

    [Fact]
    public async Task Blank_title_refuses_before_any_call()
    {
        var (h, c) = Setup(OneLayer);
        await Assert.ThrowsAsync<MoveTargetException>(() => MoveTarget.CreateAsync(c, "none.zip", "Parcels", " ", Defs));
        Assert.Empty(h.Calls);
    }
}
