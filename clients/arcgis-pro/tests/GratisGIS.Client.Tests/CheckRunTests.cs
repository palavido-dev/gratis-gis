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
        public bool HasShapes { get; set; }
        public IReadOnlyList<string> LeftOutFields { get; set; } = new[] { "gps_accuracy" };
        public Exception? ThrowOnSecondRead { get; set; }
        public int ReadCount => _read;
        public async IAsyncEnumerable<SourceRow> ReadRowsAsync([System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken ct)
        {
            var n = _read++;
            if (n == 1 && ThrowOnSecondRead is not null) throw ThrowOnSecondRead;
            foreach (var r in Reads[Math.Min(n, Reads.Count - 1)]) { await Task.Yield(); yield return r; }
        }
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
    public async Task The_outcome_carries_the_copy_it_was_run_for_and_the_portal_version_it_saw()
    {
        var src = new FakeSource { Reads = { Rows }, Edits = { DateTimeOffset.Parse("2026-12-01T00:00:00Z") } };
        var tied = await new CheckRun(SamePortal(9)).RunAsync(src, Item, "l", Kinds, null, null, null, new CopyIdentity("run1", "job1"));
        Assert.Equal("run1", tied.RunId);
        Assert.Equal("job1", tied.CopyJobId);
        Assert.Equal(9, tied.Report!.PortalVersion);
        Assert.Equal(Kinds.Count, tied.Report.CheckedFieldCount);
        Assert.False(tied.Report.HasShapes);
        Assert.False(tied.Report.HasDateFields);
        var bare = await new CheckRun(SamePortal(9)).RunAsync(new FakeSource { Reads = { Rows }, Edits = { DateTimeOffset.Parse("2026-12-01T00:00:00Z") } }, Item, "l", Kinds, null, null, null);
        Assert.Null(bare.RunId);
        var failed = await new CheckRun(SamePortal()).RunAsync(new FakeSource(), Item, "l", Kinds, null, null, null, new CopyIdentity("run1", "job1"));
        Assert.Equal("run1", failed.RunId);
    }

    [Fact]
    public async Task The_fingerprint_taken_before_a_copy_equals_the_checks_own_digest_of_the_same_source()
    {
        var src = new FakeSource { Reads = { Rows }, Edits = { DateTimeOffset.Parse("2026-12-01T00:00:00Z") } };
        var before = await CheckRun.SourceDigestAsync(new FakeSource { Reads = { Rows } }, Kinds, null, null);
        var rep = (await new CheckRun(SamePortal()).RunAsync(src, Item, "l", Kinds, null, null, null)).Report!;
        Assert.Equal(rep.SourceDigest, before);
    }

    [Fact]
    public async Task An_unchanged_pair_with_an_unchanged_source_matches_and_the_source_is_read_twice()
    {
        var src = new FakeSource { Reads = { Rows }, Edits = { DateTimeOffset.Parse("2026-12-01T00:00:00Z") } };
        var outcome = await new CheckRun(SamePortal()).RunAsync(src, Item, "l", Kinds, null, null, null); var rep = outcome.Report!;
        Assert.True(rep.AllMatch);
        Assert.False(string.IsNullOrEmpty(rep.SourceDigest));
        Assert.Equal(2, rep.Matched);
        Assert.Equal(2, src.ReadCount);
    }

    [Fact]
    public async Task A_source_that_changed_between_the_two_reads_is_never_a_match()
    {
        var after = new[] { Src("a", 1L, "x"), Src("b", 2L, "CHANGED") };
        var src = new FakeSource { Reads = { Rows, after }, Edits = { DateTimeOffset.Parse("2026-12-01T00:00:00Z") } };
        var outcome = await new CheckRun(SamePortal()).RunAsync(src, Item, "l", Kinds, null, null, null); var rep = outcome.Report!;
        Assert.True(rep.SourceChanged);
        Assert.False(rep.AllMatch);
        Assert.Contains(rep.Lines(), l => l.Contains("source layer changed"));
    }

    [Fact]
    public async Task A_later_edit_date_after_the_check_is_a_change_even_when_the_rows_look_equal()
    {
        var src = new FakeSource { Reads = { Rows }, Edits = { DateTimeOffset.Parse("2026-12-01T00:00:00Z"), DateTimeOffset.Parse("2026-12-02T00:00:00Z") } };
        var outcome = await new CheckRun(SamePortal()).RunAsync(src, Item, "l", Kinds, null, null, null); var rep = outcome.Report!;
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
        var outcome = await new CheckRun(SamePortal()).RunAsync(src, Item, "l", Kinds, null, null, null); var rep = outcome.Report!;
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
        var outcome = await new CheckRun(portal).RunAsync(src, Item, "l", Kinds, null, null, null); var rep = outcome.Report!;
        Assert.True(rep.PortalChanged);
        Assert.False(rep.AllMatch);
    }

    [Fact]
    public async Task A_value_that_does_not_fit_is_cannot_compare_and_named_in_the_report()
    {
        var bad = new[] { Src("a", "not a number", "x"), Src("b", 2L, "y") };
        var src = new FakeSource { Reads = { bad } };
        var outcome = await new CheckRun(SamePortal()).RunAsync(src, Item, "l", Kinds, null, null, null); var rep = outcome.Report!;
        Assert.Equal(new[] { "a" }, rep.CannotCompare);
        Assert.False(rep.AllMatch);
    }

    [Fact]
    public async Task A_layer_with_true_curves_is_never_a_match()
    {
        var src = new FakeSource { Reads = { Rows }, HasTrueCurves = true };
        var outcome = await new CheckRun(SamePortal()).RunAsync(src, Item, "l", Kinds, null, null, null); var rep = outcome.Report!;
        Assert.False(rep.AllMatch);
        Assert.Equal(2, rep.CannotCompare.Count);
    }

    [Fact]
    public async Task A_row_only_in_the_source_is_missing_and_a_row_only_in_the_portal_is_extra()
    {
        var src = new FakeSource { Reads = { new[] { Src("a", 1L, "x"), Src("c", 3L, "z") } } };
        var outcome = await new CheckRun(SamePortal()).RunAsync(src, Item, "l", Kinds, null, null, null); var rep = outcome.Report!;
        Assert.Equal(new[] { "c" }, rep.MissingOnPortal);
        Assert.Equal(new[] { "b" }, rep.ExtraOnPortal);
    }

    // ---- dates, the "not part of this check" block, refusals, and a check that does not finish

    private static readonly Dictionary<string, HashKind> DateKinds = new() { ["d"] = HashKind.DateTime };
    private const string DateFields = "[{\"name\":\"d\",\"label\":\"D\",\"portalType\":\"date\",\"kind\":\"datetime\",\"tag\":5}]";

    private static string DatePage(string rows) =>
        $"{{\"hashSpec\":2,\"syncVersion\":5,\"asOf\":\"t\",\"hasGeometry\":false,\"fields\":{DateFields},\"rows\":[{rows}],\"nextCursor\":null}}";

    [Fact]
    public async Task A_layer_with_dates_passes_when_the_zone_is_given_and_never_when_it_is_not()
    {
        var offsets = () => new OffsetWriter(TimeZoneInfo.Utc);
        var when = new DateTime(2026, 6, 1, 12, 30, 0, DateTimeKind.Unspecified);
        var rows = new[] { new SourceRow("a", new Dictionary<string, object?> { ["d"] = when }, null) };
        var attr = new SourceValueAdapter(offsets()).HashRow(new[] { new HashedField("d", HashKind.DateTime) }, rows[0].Values, "a").Attr.Attr;
        var portal = () => Portal(r => DatePage(Q(r, "limit") == "0" ? "" : Row("a", attr)));
        var ok = await new CheckRun(portal()).RunAsync(new FakeSource { Reads = { rows } }, Item, "l", DateKinds, null, offsets(), null);
        Assert.True(ok.Report!.AllMatch);
        var none = await new CheckRun(portal()).RunAsync(new FakeSource { Reads = { rows } }, Item, "l", DateKinds, null, null, null);
        Assert.False(none.Report!.AllMatch);
        Assert.Equal(new[] { "a" }, none.Report.CannotCompare);
    }

    [Fact]
    public async Task What_was_not_compared_is_always_in_the_report_next_to_a_match()
    {
        var src = new FakeSource { Reads = { Rows }, LeftOutFields = new[] { "gps_accuracy", "submitted_by" } };
        var outcome = await new CheckRun(SamePortal()).RunAsync(src, Item, "l", Kinds, null, null, null);
        Assert.True(outcome.Report!.AllMatch);
        var lines = outcome.Lines();
        Assert.Contains("Not part of this check:", lines);
        Assert.Contains(lines, l => l.Contains("Photos"));
        Assert.Contains(lines, l => l.Contains("Related records"));
        Assert.Contains(lines, l => l.Contains("Z and M"));
        Assert.Contains(lines, l => l.Contains("curves"));
        Assert.Contains(lines, l => l.Contains("gps_accuracy, submitted_by"));
        Assert.Contains(lines, l => l.Contains("Yes/no"));
        Assert.True(lines.ToList().IndexOf("Not part of this check:") > lines.ToList().FindIndex(l => l.Contains("rows match")));
        Assert.Equal(ComparisonReport.UndoneEditNote, lines[^1]);
    }

    [Fact]
    public async Task A_field_in_the_source_and_not_in_the_portal_is_named_before_any_row_is_read()
    {
        var src = new FakeSource { Reads = { Rows } };
        var more = new Dictionary<string, HashKind>(Kinds) { ["extra_in_source"] = HashKind.Text };
        var outcome = await new CheckRun(SamePortal()).RunAsync(src, Item, "l", more, null, null, null);
        Assert.Null(outcome.Report);
        Assert.Contains("extra_in_source", outcome.DidNotFinish);
        Assert.Equal(0, src.ReadCount);
        var fewer = new Dictionary<string, HashKind> { ["n"] = HashKind.Int };
        var o2 = await new CheckRun(SamePortal()).RunAsync(new FakeSource { Reads = { Rows } }, Item, "l", fewer, null, null, null);
        Assert.Contains("s", o2.DidNotFinish);
        Assert.Contains("not in the source", o2.DidNotFinish);
    }

    [Fact]
    public async Task A_source_with_shapes_against_a_portal_without_is_refused_plainly_even_when_no_row_has_a_shape()
    {
        var src = new FakeSource { Reads = { Rows }, HasShapes = true };
        var outcome = await new CheckRun(SamePortal()).RunAsync(src, Item, "l", Kinds, null, null, null);
        Assert.Null(outcome.Report);
        Assert.Contains("has shapes and the layer in GratisGIS has none", outcome.DidNotFinish);
    }

    [Fact]
    public async Task A_layer_over_the_row_limit_is_refused_with_a_plain_line()
    {
        IReadOnlyList<SourceRow> big = Enumerable.Range(0, CheckRun.MaxRows + 1).Select(i => Src("id" + i, 1L, "x")).ToList();
        var outcome = await new CheckRun(SamePortal()).RunAsync(new FakeSource { Reads = { big } }, Item, "l", Kinds, null, null, null);
        Assert.Null(outcome.Report);
        Assert.Contains("not available yet", outcome.DidNotFinish);
        Assert.Contains("Nothing was compared", outcome.DidNotFinish);
    }

    [Fact]
    public async Task An_error_a_cancel_or_an_expired_sign_in_ends_in_the_check_did_not_finish()
    {
        foreach (var boom in new Exception[] { new InvalidOperationException("the geodatabase went away"), new OperationCanceledException(), new PortalException("Your sign-in expired.") })
        {
            var src = new FakeSource { Reads = { Rows }, ThrowOnSecondRead = boom };
            var outcome = await new CheckRun(SamePortal()).RunAsync(src, Item, "l", Kinds, null, null, null);
            Assert.Null(outcome.Report);
            Assert.StartsWith("The check did not finish:", outcome.Lines()[0]);
            Assert.Contains(outcome.Lines(), l => l.Contains("nothing can be said"));
        }
        // And a portal call that throws halfway.
        var calls = 0;
        var portal = Portal(r => Q(r, "limit") == "0" ? Page(5, "", null) : (++calls == 1 ? Page(5, Row("a", AttrOf(1L, "x")), "c1") : throw new HttpRequestException("connection lost")));
        var o = await new CheckRun(portal).RunAsync(new FakeSource { Reads = { Rows } }, Item, "l", Kinds, null, null, null);
        Assert.Null(o.Report);
        Assert.StartsWith("The check did not finish:", o.Lines()[0]);
    }

    [Fact]
    public void The_digest_does_not_depend_on_the_order_rows_arrive_in_and_sees_any_change()
    {
        var a = new MarkerDigest(); var b = new MarkerDigest(); var c = new MarkerDigest();
        var r1 = new RowHashPair("A", "x", "y"); var r2 = new RowHashPair("b", "p", "q");
        a.Add(r1); a.Add(r2); b.Add(r2); b.Add(new RowHashPair("a", "x", "y"));
        c.Add(r1); c.Add(new RowHashPair("b", "p", "Q"));
        Assert.Equal(a.Result(), b.Result());
        Assert.NotEqual(a.Result(), c.Result());
    }
}
