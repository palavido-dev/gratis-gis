// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Net;
using GratisGIS.Client;
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class PortalShapeReaderTests
{
    private const string A = "51000000-0000-4000-8000-00000000000a";
    private const string B = "51000000-0000-4000-8000-00000000000b";

    private static PortalClient Client(FakeHandler h) => new(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k"));

    private static string Answer(string shapes, string cs = "EPSG:4326", string decimals = "15", string simplified = "false") =>
        "{\"coordinateSystem\":\"" + cs + "\",\"decimals\":" + decimals + ",\"simplified\":" + simplified + ",\"shapes\":[" + shapes + "]}";

    private static string Shape(string id, string geometry = "{\"type\":\"Point\",\"coordinates\":[1.123456789,2]}", string found = "true", string hasShape = "true", string z = "false", string m = "false") =>
        "{\"id\":\"" + id + "\",\"found\":" + found + ",\"hasShape\":" + hasShape + ",\"hasZ\":" + z + ",\"hasM\":" + m + ",\"geometry\":" + geometry + "}";

    private static FakeHandler Portal(Func<HttpRequestMessage, string> answer, HttpStatusCode code = HttpStatusCode.OK)
    {
        var h = new FakeHandler();
        h.On(HttpMethod.Get, "/row-shapes", r => FakeHandler.Json(answer(r), code));
        return h;
    }

    [Fact]
    public async Task A_shape_is_read_with_its_exact_numbers_and_the_portal_is_asked_once_for_a_batch()
    {
        var h = Portal(_ => Answer(Shape(A) + "," + Shape(B)));
        var reader = new PortalShapeReader(Client(h), "item-1", "main");
        await reader.PrepareAsync(new[] { A, B.ToUpperInvariant() }, default);
        var a = await reader.ReadAsync("{" + A + "}", default);
        var b = await reader.ReadAsync(B, default);
        Assert.Equal((1.123456789, 2.0), a.Shape!.Parts.Single().Single().Single());
        Assert.NotNull(b.Shape);
        Assert.Single(h.Calls);
        Assert.Contains("/items/item-1/layers/main/row-shapes?ids=", h.Calls[0].Url);
    }

    [Fact]
    public async Task More_than_a_hundred_rows_go_in_batches_and_a_row_already_read_is_not_asked_again()
    {
        var ids = Enumerable.Range(0, 250).Select(n => $"51000000-0000-4000-8000-{n:x12}").ToList();
        var h = Portal(r =>
        {
            var asked = Uri.UnescapeDataString(r.RequestUri!.Query).Replace("?ids=", "").Split(',');
            Assert.True(asked.Length <= 100);
            return Answer(string.Join(",", asked.Select(i => Shape(i))));
        });
        var reader = new PortalShapeReader(Client(h), "item-1", "main");
        await reader.PrepareAsync(ids, default);
        Assert.Equal(3, h.Calls.Count);
        await reader.PrepareAsync(ids, default);
        await reader.ReadAsync(ids[0], default);
        Assert.Equal(3, h.Calls.Count);
    }

    [Theory]
    [InlineData("EPSG:3857", "15", "false")]   // another coordinate system
    [InlineData("EPSG:4326", "6", "false")]    // rounded to 6 decimals
    [InlineData("EPSG:4326", "15", "true")]    // simplified
    [InlineData("EPSG:4326", "8", "false")]    // under the 9 decimals the check needs
    public async Task Shapes_that_are_rounded_simplified_or_in_another_system_are_not_used(string cs, string decimals, string simplified)
    {
        var reader = new PortalShapeReader(Client(Portal(_ => Answer(Shape(A), cs, decimals, simplified))), "item-1", "main");
        var r = await reader.ReadAsync(A, default);
        Assert.Null(r.Shape);
        Assert.Contains("cannot be compared", r.Why);
    }

    [Fact]
    public async Task An_answer_that_leaves_out_the_precision_statements_is_not_used()
    {
        var reader = new PortalShapeReader(Client(Portal(_ => "{\"shapes\":[" + Shape(A) + "]}")), "item-1", "main");
        Assert.Null((await reader.ReadAsync(A, default)).Shape);
    }

    [Theory]
    [InlineData("found", "false", "is not in GratisGIS")]
    [InlineData("hasShape", "false", "has no shape")]
    [InlineData("z", "true", "Z or M")]
    [InlineData("m", "true", "Z or M")]
    public async Task A_row_that_is_missing_has_no_shape_or_has_z_or_m_gives_the_reason_and_no_shape(string what, string value, string expected)
    {
        var shape = what switch
        {
            "found" => Shape(A, found: value),
            "hasShape" => Shape(A, hasShape: value),
            "z" => Shape(A, z: value),
            _ => Shape(A, m: value),
        };
        var r = await new PortalShapeReader(Client(Portal(_ => Answer(shape))), "item-1", "main").ReadAsync(A, default);
        Assert.Null(r.Shape);
        Assert.Contains(expected, r.Why);
    }

    [Fact]
    public async Task A_flag_the_portal_did_not_state_counts_as_set()
    {
        var noFlags = "{\"id\":\"" + A + "\",\"found\":true,\"hasShape\":true,\"geometry\":{\"type\":\"Point\",\"coordinates\":[1,2]}}";
        var r = await new PortalShapeReader(Client(Portal(_ => Answer(noFlags))), "item-1", "main").ReadAsync(A, default);
        Assert.Null(r.Shape);
    }

    [Fact]
    public async Task A_row_the_portal_did_not_answer_or_answered_twice_or_we_did_not_ask_for_gets_no_shape_from_that_answer()
    {
        var other = "51000000-0000-4000-8000-0000000000cc";
        var reader = new PortalShapeReader(Client(Portal(_ => Answer(Shape(other) + "," + Shape(B) + "," + Shape(B)))), "item-1", "main");
        await reader.PrepareAsync(new[] { A, B }, default);
        Assert.Contains("no answer", (await reader.ReadAsync(A, default)).Why);
        Assert.NotNull((await reader.ReadAsync(B, default)).Shape);   // answered twice: the first one stays, the second is ignored
        var c = await reader.ReadAsync(other, default);               // not asked for: read on its own
        Assert.NotNull(c);
    }

    [Fact]
    public async Task An_older_portal_without_the_route_says_to_update_it()
    {
        var h = new FakeHandler();   // nothing registered: 404
        var r = await new PortalShapeReader(Client(h), "item-1", "main").ReadAsync(A, default);
        Assert.Null(r.Shape);
        Assert.Contains("Update the portal", r.Why);
    }

    [Fact]
    public async Task A_failed_batch_is_one_reason_for_every_row_in_the_fallback_and_nothing_is_read_row_by_row()
    {
        var src = new ShapeFallbackTests.FakeReader();
        src.Shapes["51000000-0000-4000-8000-00000000000a"] = new ShapeRead(new ShapeParts(1, new[] { (IReadOnlyList<IReadOnlyList<(double X, double Y)>>)new List<IReadOnlyList<(double X, double Y)>> { new List<(double X, double Y)> { (1.123456789, 2) } } }));
        var h = Portal(_ => "{\"message\":\"boom\"}", HttpStatusCode.InternalServerError);
        var fallback = new ShapeFallback(src, new PortalShapeReader(Client(h), "item-1", "main"), ShapeCompare.Degrees, 0.01, "none");
        var results = await fallback.CheckAsync(new[] { A, B }, default);
        Assert.All(results.Values, r => Assert.Equal(ShapeOutcome.CannotCompare, r.Outcome));
        Assert.Contains("shapes could not be read", results[A].Why);
        Assert.Single(h.Calls);
    }

    [Fact]
    public async Task The_whole_fallback_settles_a_row_from_the_portal_and_a_source_reader()
    {
        var src = new ShapeFallbackTests.FakeReader();
        src.Shapes[A] = new ShapeRead(new ShapeParts(1, new[] { (IReadOnlyList<IReadOnlyList<(double X, double Y)>>)new List<IReadOnlyList<(double X, double Y)>> { new List<(double X, double Y)> { (1.123456789, 2) } } }));
        src.Shapes[B] = new ShapeRead(new ShapeParts(1, new[] { (IReadOnlyList<IReadOnlyList<(double X, double Y)>>)new List<IReadOnlyList<(double X, double Y)>> { new List<(double X, double Y)> { (1.123456789, 2.001) } } }));
        var h = Portal(_ => Answer(Shape(A) + "," + Shape(B)));
        var results = await new ShapeFallback(src, new PortalShapeReader(Client(h), "item-1", "main"), ShapeCompare.Degrees, 0.01, "none").CheckAsync(new[] { A, B }, default);
        Assert.Equal(ShapeOutcome.WithinTolerance, results[A].Outcome);
        Assert.Equal(ShapeOutcome.Different, results[B].Outcome);   // 0.001 degrees of latitude is about 111 m
        Assert.Single(h.Calls);
    }

    private static string Flagged(string id, string flag) =>
        "{\"id\":\"" + id + "\",\"found\":true,\"hasShape\":true,\"hasZ\":false,\"hasM\":false,\"" + flag + "\":true,\"geometry\":null}";

    [Fact]
    public async Task The_moment_the_hashes_were_read_at_is_sent_with_every_shape_read()
    {
        var h = Portal(_ => Answer(Shape(A)));
        await new PortalShapeReader(Client(h), "item-1", "main", "2026-12-25T10:00:00.000Z").ReadAsync(A, default);
        Assert.Contains("asOf=2026-12-25T10%3A00%3A00.000Z", h.Calls[0].Url);
        var h2 = Portal(_ => Answer(Shape(A)));
        await new PortalShapeReader(Client(h2), "item-1", "main").ReadAsync(A, default);
        Assert.DoesNotContain("asOf", h2.Calls[0].Url);
    }

    [Fact]
    public async Task A_shape_the_portal_says_is_too_large_is_not_comparable()
    {
        var r = await new PortalShapeReader(Client(Portal(_ => Answer(Flagged(A, "tooLarge")))), "item-1", "main").ReadAsync(A, default);
        Assert.Null(r.Shape);
        Assert.Contains("too large", r.Why);
    }

    [Fact]
    public async Task Rows_the_portal_did_not_send_because_its_answer_was_full_are_asked_for_again_in_smaller_calls()
    {
        var ids = new[] { A, B, "51000000-0000-4000-8000-00000000000c", "51000000-0000-4000-8000-00000000000d" };
        var h = Portal(r =>
        {
            var asked = Uri.UnescapeDataString(r.RequestUri!.Query).Replace("?ids=", "").Split('&')[0].Split(',');
            // The portal sends only the first row of any call and leaves the rest.
            return Answer(Shape(asked[0]) + string.Concat(asked.Skip(1).Select(i => "," + Flagged(i, "notSent"))));
        });
        var reader = new PortalShapeReader(Client(h), "item-1", "main");
        await reader.PrepareAsync(ids, default);
        foreach (var id in ids) Assert.NotNull((await reader.ReadAsync(id, default)).Shape);
        Assert.True(h.Calls.Count >= 3 && h.Calls.Count <= ids.Length);
    }

    [Fact]
    public async Task A_row_left_out_even_when_asked_alone_is_not_comparable()
    {
        var h = Portal(_ => Answer(Flagged(A, "notSent")));
        var r = await new PortalShapeReader(Client(h), "item-1", "main").ReadAsync(A, default);
        Assert.Null(r.Shape);
        Assert.Single(h.Calls);
    }

    [Fact]
    public async Task A_busy_portal_is_asked_again_after_a_pause_and_then_answers()
    {
        var n = 0;
        var h = new FakeHandler();
        h.On(HttpMethod.Get, "/row-shapes", _ => ++n < 3 ? FakeHandler.Json("{\"message\":\"busy\"}", (HttpStatusCode)429) : FakeHandler.Json(Answer(Shape(A))));
        var pauses = new List<TimeSpan>();
        var r = await new PortalShapeReader(Client(h), "item-1", "main", null, (d, _) => { pauses.Add(d); return Task.CompletedTask; }).ReadAsync(A, default);
        Assert.NotNull(r.Shape);
        Assert.Equal(2, pauses.Count);
        Assert.All(pauses, p => Assert.Equal(PortalShapeReader.BusyPause, p));
    }

    [Fact]
    public async Task A_portal_that_stays_busy_gives_up_after_a_few_tries_and_the_rows_are_not_comparable()
    {
        var h = new FakeHandler();
        h.On(HttpMethod.Get, "/row-shapes", _ => FakeHandler.Json("{\"message\":\"busy\"}", (HttpStatusCode)429));
        var pauses = 0;
        var r = await new PortalShapeReader(Client(h), "item-1", "main", null, (_, _) => { pauses++; return Task.CompletedTask; }).ReadAsync(A, default);
        Assert.Null(r.Shape);
        Assert.Contains("too busy", r.Why);
        Assert.Equal(PortalShapeReader.BusyTries, h.Calls.Count);
        Assert.Equal(PortalShapeReader.BusyTries - 1, pauses);
    }

    [Fact]
    public async Task Once_a_batch_has_given_up_on_a_busy_portal_the_rest_are_settled_at_once()
    {
        var ids = Enumerable.Range(0, 250).Select(n => $"51000000-0000-4000-8000-{n:x12}").ToList();
        var h = new FakeHandler();
        h.On(HttpMethod.Get, "/row-shapes", _ => FakeHandler.Json("{\"message\":\"busy\"}", (HttpStatusCode)429));
        var reader = new PortalShapeReader(Client(h), "item-1", "main", null, (_, _) => Task.CompletedTask);
        await reader.PrepareAsync(ids, default);
        Assert.Equal(PortalShapeReader.BusyTries, h.Calls.Count);   // one batch's tries, not three batches'
        Assert.Contains("too busy", (await reader.ReadAsync(ids[249], default)).Why);
        Assert.Equal(PortalShapeReader.BusyTries, h.Calls.Count);
    }
}
