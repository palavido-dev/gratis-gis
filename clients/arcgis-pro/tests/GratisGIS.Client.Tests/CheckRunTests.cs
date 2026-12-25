// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;

namespace GratisGIS.Client.Tests;

public class CheckRunTests
{
    private const string Item = "11111111-1111-1111-1111-111111111111";
    private static readonly Dictionary<string, HashKind> Kinds = new() { ["n"] = HashKind.Int, ["s"] = HashKind.Text };
    private const string FieldsJson = "[{\"name\":\"n\",\"label\":\"N\",\"portalType\":\"number\",\"kind\":\"int\",\"tag\":2},{\"name\":\"s\",\"label\":\"S\",\"portalType\":\"string\",\"kind\":\"text\",\"tag\":1}]";

    private static string Page(long sync, string rows, string? next) =>
        $"{{\"hashSpec\":2,\"syncVersion\":{sync},\"asOf\":\"t\",\"hasGeometry\":false,\"fields\":{FieldsJson},\"rows\":[{rows}],\"nextCursor\":{(next is null ? "null" : "\"" + next + "\"")}}}";

    private static string AttrOf(object n, object s) =>
        new SourceValueAdapter(null).HashRow(Kinds.Select(k => new HashedField(k.Key, k.Value)).OrderBy(f => f.Name, StringComparer.Ordinal), new Dictionary<string, object?> { ["n"] = n, ["s"] = s }, "x").Attr.Attr;

    private static SourceRow Src(string id, object n, object s) => new(id, new Dictionary<string, object?> { ["n"] = n, ["s"] = s }, null);

    private static string Row(string id, string attr) => $"{{\"id\":\"{id}\",\"attr\":\"{attr}\",\"geom\":\"none\"}}";

    private sealed class FakeSource : ISourceLayer
    {
        public List<IReadOnlyList<SourceRow>> Reads = new();
        public List<DateTimeOffset?> Edits = new();
        private int _read, _edit;
        public bool HasTrueCurves { get; set; }
        public int ReadCount => _read;
        public Task<IReadOnlyList<SourceRow>> ReadRowsAsync(CancellationToken ct) => Task.FromResult(Reads[Math.Min(_read++, Reads.Count - 1)]);
        public Task<DateTimeOffset?> LatestEditAsync(CancellationToken ct) => Task.FromResult(Edits.Count == 0 ? null : Edits[Math.Min(_edit++, Edits.Count - 1)]);
    }

    private static RowHashClient Portal(Func<HttpRequestMessage, string> answer)
    {
        var h = new FakeHandler().On(HttpMethod.Get, "row-hashes", req => FakeHandler.Json(answer(req)));
        return new RowHashClient(new PortalClient(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k")));
    }

    private static string Q(HttpRequestMessage r, string key) => System.Web.HttpUtility.ParseQueryString(r.RequestUri!.Query)[key] ?? "";

    private static readonly IReadOnlyList<SourceRow> Rows = new[] { Src("a", 1L, "x"), Src("b", 2L, "y") };
    private static string PortalRows() => Row("a", AttrOf(1L, "x")) + "," + Row("b", AttrOf(2L, "y"));

    private static RowHashClient SamePortal(long version = 5) => Portal(r => Q(r, "limit") == "0" ? Page(version, "", null) : Page(version, PortalRows(), null));

    [Fact]
    public async Task An_unchanged_pair_with_an_unchanged_source_matches_and_the_source_is_read_twice()
    {
        var src = new FakeSource { Reads = { Rows }, Edits = { DateTimeOffset.Parse("2026-12-01T00:00:00Z") } };
        var rep = await new CheckRun(SamePortal()).RunAsync(src, Item, "l", Kinds, null, null);
        Assert.True(rep.AllMatch);
        Assert.Equal(2, rep.Matched);
        Assert.Equal(2, src.ReadCount);
    }

    [Fact]
    public async Task A_source_that_changed_between_the_two_reads_is_never_a_match()
    {
        var after = new[] { Src("a", 1L, "x"), Src("b", 2L, "CHANGED") };
        var src = new FakeSource { Reads = { Rows, after }, Edits = { DateTimeOffset.Parse("2026-12-01T00:00:00Z") } };
        var rep = await new CheckRun(SamePortal()).RunAsync(src, Item, "l", Kinds, null, null);
        Assert.True(rep.SourceChanged);
        Assert.False(rep.AllMatch);
        Assert.Contains(rep.Lines(), l => l.Contains("source layer changed"));
    }

    [Fact]
    public async Task A_later_edit_date_after_the_check_is_a_change_even_when_the_rows_look_equal()
    {
        var src = new FakeSource { Reads = { Rows }, Edits = { DateTimeOffset.Parse("2026-12-01T00:00:00Z"), DateTimeOffset.Parse("2026-12-02T00:00:00Z") } };
        var rep = await new CheckRun(SamePortal()).RunAsync(src, Item, "l", Kinds, null, null);
        Assert.True(rep.SourceChanged);
        Assert.False(rep.AllMatch);
    }

    [Fact]
    public async Task An_edit_date_given_once_is_unknown_and_never_a_match()
    {
        var src = new FakeSource { Reads = { Rows } };
        // Before gives nothing, after gives a date: the fake's list is read in order, so give them through two reads.
        src.Edits.Add(null);
        src.Edits.Add(DateTimeOffset.Parse("2026-12-02T00:00:00Z"));
        var rep = await new CheckRun(SamePortal()).RunAsync(src, Item, "l", Kinds, null, null);
        Assert.True(rep.SourceChangeUnknown);
        Assert.False(rep.AllMatch);
    }

    [Fact]
    public async Task A_layer_that_changed_on_the_portal_between_pages_is_never_a_match()
    {
        var calls = 0;
        var portal = Portal(r => Q(r, "limit") == "0" ? Page(5, "", null)
            : ++calls == 1 ? Page(5, Row("a", AttrOf(1L, "x")), "c1") : Page(6, Row("b", AttrOf(2L, "y")), null));
        var src = new FakeSource { Reads = { Rows } };
        var rep = await new CheckRun(portal).RunAsync(src, Item, "l", Kinds, null, null);
        Assert.True(rep.PortalChanged);
        Assert.False(rep.AllMatch);
    }

    [Fact]
    public async Task A_value_that_does_not_fit_is_cannot_compare_and_named_in_the_report()
    {
        var bad = new[] { Src("a", "not a number", "x"), Src("b", 2L, "y") };
        var src = new FakeSource { Reads = { bad } };
        var rep = await new CheckRun(SamePortal()).RunAsync(src, Item, "l", Kinds, null, null);
        Assert.Equal(new[] { "a" }, rep.CannotCompare);
        Assert.False(rep.AllMatch);
    }

    [Fact]
    public async Task A_layer_with_true_curves_is_never_a_match()
    {
        var src = new FakeSource { Reads = { Rows }, HasTrueCurves = true };
        var rep = await new CheckRun(SamePortal()).RunAsync(src, Item, "l", Kinds, null, null);
        Assert.False(rep.AllMatch);
        Assert.Equal(2, rep.CannotCompare.Count);
    }

    [Fact]
    public async Task A_row_only_in_the_source_is_missing_and_a_row_only_in_the_portal_is_extra()
    {
        var src = new FakeSource { Reads = { new[] { Src("a", 1L, "x"), Src("c", 3L, "z") } } };
        var rep = await new CheckRun(SamePortal()).RunAsync(src, Item, "l", Kinds, null, null);
        Assert.Equal(new[] { "c" }, rep.MissingOnPortal);
        Assert.Equal(new[] { "b" }, rep.ExtraOnPortal);
    }
}
