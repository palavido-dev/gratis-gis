// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;
using GratisGIS.Client.Move;

namespace GratisGIS.Client.Tests;

public class RowHashClientTests
{
    private const string Item = "11111111-1111-1111-1111-111111111111";
    private static readonly Grid TestGrid = new(-400, -400, 8.98315284119521e-9);

    private static string Fields(string kindOfN = "int") =>
        $"[{{\"name\":\"n\",\"label\":\"N\",\"portalType\":\"number\",\"kind\":\"{kindOfN}\",\"tag\":2}},{{\"name\":\"s\",\"label\":\"S\",\"portalType\":\"string\",\"kind\":\"text\",\"tag\":1}}]";

    private static string Page(int spec, long sync, string asOf, bool geom, string fields, string rows, string? next) =>
        $"{{\"hashSpec\":{spec},\"syncVersion\":{sync},\"asOf\":\"{asOf}\",\"hasGeometry\":{(geom ? "true" : "false")},\"fields\":{fields},\"rows\":[{rows}],\"nextCursor\":{(next is null ? "null" : "\"" + next + "\"")}}}";

    private static string Row(string id, string attr, string geom = "none") => $"{{\"id\":\"{id}\",\"attr\":\"{attr}\",\"geom\":\"{geom}\"}}";

    private static (RowHashClient Client, FakeHandler H) Setup(Func<HttpRequestMessage, string> answer)
    {
        var h = new FakeHandler().On(HttpMethod.Get, "row-hashes", req => FakeHandler.Json(answer(req)));
        var client = new PortalClient(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k"));
        return (new RowHashClient(client), h);
    }

    private static string Q(HttpRequestMessage r, string key) =>
        System.Web.HttpUtility.ParseQueryString(r.RequestUri!.Query)[key] ?? "";

    private static readonly Dictionary<string, HashKind> Kinds = new() { ["n"] = HashKind.Int };

    [Fact]
    public async Task Pages_are_followed_by_their_cursor_and_the_first_moment_is_echoed_back()
    {
        var (c, h) = Setup(r => Q(r, "limit") == "0"
            ? Page(2, 5, "2026-12-24T00:00:00.000Z", false, Fields(), "", null)
            : Q(r, "after") switch
            {
                "" => Page(2, 5, "2026-12-24T00:00:01.000Z", false, Fields(), Row("a", "h1") + "," + Row("b", "h2"), "c1"),
                "c1" => Page(2, 5, "2026-12-24T00:00:01.000Z", false, Fields(), Row("c", "h3"), null),
                _ => throw new InvalidOperationException(),
            });
        var all = await c.AllRowsAsync(Item, "layer", Kinds, null, pageSize: 2);
        Assert.Equal(new[] { "a", "b", "c" }, all.Rows.Select(r => r.Id));
        Assert.Equal(2, all.Pages);
        Assert.Equal(new PortalVersions(5, 5), all.Versions);
        Assert.False(all.Versions.Changed);
        var data = h.Calls.Where(x => !x.Url.Contains("limit=0")).ToList();
        Assert.Equal(2, data.Count);
        Assert.DoesNotContain("asOf", data[0].Url);
        Assert.Contains("asOf=2026-12-24T00%3A00%3A01.000Z", data[1].Url);
        Assert.Contains("after=c1", data[1].Url);
        Assert.Contains("kinds=n%3Aint", data[0].Url);
    }

    [Fact]
    public async Task The_grid_goes_with_every_data_page_exactly_and_is_required_for_a_layer_with_shapes()
    {
        var (c, h) = Setup(r => Q(r, "limit") == "0"
            ? Page(2, 1, "t", true, Fields(), "", null)
            : Page(2, 1, "t", true, Fields(), Row("a", "h1", new string('a', 64)), null));
        var all = await c.AllRowsAsync(Item, "layer", Kinds, TestGrid);
        Assert.Single(all.Rows);
        var url = h.Calls.Last().Url;
        Assert.Contains("xmin=-400", url);
        Assert.Contains("resolution=8.98315284119521E-09", url);
        var ex = await Assert.ThrowsAsync<RowHashRefused>(() => c.AllRowsAsync(Item, "layer", Kinds, null));
        Assert.Contains("grid", ex.Message);
    }

    [Fact]
    public async Task A_layer_that_changed_between_pages_has_a_changed_version_and_the_compare_is_not_trusted()
    {
        var calls = 0;
        var (c, _) = Setup(r => Q(r, "limit") == "0"
            ? Page(2, 5, "t", false, Fields(), "", null)
            : ++calls == 1 ? Page(2, 5, "t", false, Fields(), Row("a", "h1"), "c1") : Page(2, 6, "t", false, Fields(), Row("b", "h2"), null));
        var all = await c.AllRowsAsync(Item, "layer", Kinds, null, pageSize: 1);
        Assert.True(all.Versions.Changed);
        var rows = all.Rows.ToArray();
        var rep = RowComparison.Compare(rows, rows, false, all.Versions, new SourceMarkers("m", "m"));
        Assert.False(rep.AllMatch);
        Assert.True(rep.PortalChanged);
    }

    [Fact]
    public async Task A_change_between_the_field_list_and_the_first_page_is_caught_too()
    {
        var (c, _) = Setup(r => Q(r, "limit") == "0" ? Page(2, 5, "t", false, Fields(), "", null) : Page(2, 6, "t", false, Fields(), Row("a", "h1"), null));
        Assert.True((await c.AllRowsAsync(Item, "layer", Kinds, null)).Versions.Changed);
    }

    [Fact]
    public async Task A_later_page_for_another_moment_stops_the_check()
    {
        var calls = 0;
        var (c, _) = Setup(r => Q(r, "limit") == "0"
            ? Page(2, 5, "t0", false, Fields(), "", null)
            : ++calls == 1 ? Page(2, 5, "t1", false, Fields(), Row("a", "h1"), "c1") : Page(2, 5, "t2", false, Fields(), Row("b", "h2"), null));
        var ex = await Assert.ThrowsAsync<RowHashRefused>(() => c.AllRowsAsync(Item, "layer", Kinds, null, pageSize: 1));
        Assert.Contains("different moment", ex.Message);
    }

    [Fact]
    public async Task A_different_hash_version_stops_the_check_with_a_plain_line()
    {
        var (c, _) = Setup(_ => Page(3, 5, "t", false, Fields(), "", null));
        var ex = await Assert.ThrowsAsync<RowHashRefused>(() => c.FieldsAsync(Item, "layer", Kinds));
        Assert.Contains("version 3", ex.Message);
        Assert.Contains("checks version 2", ex.Message);
    }

    [Fact]
    public async Task A_field_the_portal_hashes_as_something_else_than_asked_names_the_field_and_stops()
    {
        var (c, _) = Setup(_ => Page(2, 5, "t", false, Fields("double"), "", null));
        var ex = await Assert.ThrowsAsync<RowHashRefused>(() => c.FieldsAsync(Item, "layer", Kinds));
        Assert.Contains("n is hashed by GratisGIS as double", ex.Message);
    }

    [Fact]
    public async Task A_field_that_cannot_be_hashed_stops_the_check_instead_of_being_skipped()
    {
        var fields = "[{\"name\":\"flag\",\"label\":\"Flag\",\"portalType\":\"boolean\",\"kind\":null,\"tag\":null}]";
        var (c, _) = Setup(_ => Page(2, 5, "t", false, fields, "", null));
        var ex = await Assert.ThrowsAsync<RowHashRefused>(() => c.FieldsAsync(Item, "layer", null));
        Assert.Contains("flag", ex.Message);
        Assert.Contains("skipped", ex.Message);
    }

    [Fact]
    public async Task A_cursor_that_does_not_move_stops_the_check()
    {
        var (c, _) = Setup(r => Q(r, "limit") == "0" ? Page(2, 5, "t", false, Fields(), "", null) : Page(2, 5, "t", false, Fields(), Row("a", "h1"), "same"));
        var ex = await Assert.ThrowsAsync<RowHashRefused>(() => c.AllRowsAsync(Item, "layer", Kinds, null, pageSize: 1));
        Assert.Contains("same page cursor", ex.Message);
    }

    [Fact]
    public async Task A_page_with_no_cursor_property_is_an_error_and_not_the_end()
    {
        var (c, _) = Setup(r => Q(r, "limit") == "0" ? Page(2, 5, "t", false, Fields(), "", null)
            : Page(2, 5, "t", false, Fields(), Row("a", "h1"), null).Replace(",\"nextCursor\":null", ""));
        var ex = await Assert.ThrowsAsync<RowHashRefused>(() => c.AllRowsAsync(Item, "layer", Kinds, null, pageSize: 1));
        Assert.Contains("did not say the list had ended", ex.Message);
    }

    [Fact]
    public async Task A_changed_field_list_between_pages_stops_the_check()
    {
        var calls = 0;
        var (c, _) = Setup(r => Q(r, "limit") == "0" ? Page(2, 5, "t", false, Fields(), "", null)
            : ++calls == 1 ? Page(2, 5, "t", false, Fields(), Row("a", "h1"), "c1")
            : Page(2, 5, "t", false, Fields().Replace("\"tag\":1", "\"tag\":3"), Row("b", "h2"), null));
        var ex = await Assert.ThrowsAsync<RowHashRefused>(() => c.AllRowsAsync(Item, "layer", Kinds, null, pageSize: 1));
        Assert.Contains("changed", ex.Message);
    }

    [Fact]
    public async Task An_empty_layer_gives_no_rows_and_a_known_version()
    {
        var (c, _) = Setup(r => Page(2, 9, "t", false, Fields(), "", null));
        var all = await c.AllRowsAsync(Item, "layer", Kinds, null);
        Assert.Empty(all.Rows);
        Assert.Equal(new PortalVersions(9, 9), all.Versions);
        var rep = RowComparison.Compare(Array.Empty<RowHashPair>(), all.Rows, false, all.Versions, new SourceMarkers("m", "m"));
        Assert.False(rep.AllMatch);
    }
}
