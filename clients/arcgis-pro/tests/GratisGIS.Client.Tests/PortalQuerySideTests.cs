// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client;
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class PortalQuerySideTests
{
    private const string Item = "0f0f0f0f-0000-4000-8000-000000000001";
    private static PortalClient Client(FakeHandler h) => new(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k"));

    [Fact]
    public async Task ReadsIdsAndAsksForTheWhereClause()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/FeatureServer/2/query", """{"globalIdFieldName":"GlobalID","features":[{"attributes":{"GlobalID":"AAA"}},{"attributes":{"GlobalID":"bbb"}}]}""");
        var ids = await new PortalQuerySide(Client(h), Item, "Park Signs", 2).IdsShownAsync("AGE > 3", default);
        Assert.Equal(new[] { "AAA", "bbb" }, ids);
        Assert.Contains("where=AGE%20%3E%203", h.Calls[0].Url);
        Assert.Contains("returnGeometry=false", h.Calls[0].Url);
    }

    [Fact]
    public async Task EmptyWhereMeansEveryRow()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/query", """{"features":[]}""");
        await new PortalQuerySide(Client(h), Item, "Park Signs", 0).IdsAllAsync(default);
        Assert.Contains("where=1%3D1", h.Calls[0].Url);
    }

    [Fact]
    public async Task PagesUntilThePortalStopsSayingThereIsMore()
    {
        var n = 0;
        var h = new FakeHandler().On(HttpMethod.Get, "/query", _ => FakeHandler.Json(n++ == 0
            ? """{"exceededTransferLimit":true,"features":[{"attributes":{"GlobalID":"a"}}]}"""
            : """{"features":[{"attributes":{"GlobalID":"b"}}]}"""));
        var ids = await new PortalQuerySide(Client(h), Item, "Park Signs", 0).IdsShownAsync("x = 1", default);
        Assert.Equal(new[] { "a", "b" }, ids);
        Assert.Contains("resultOffset=2000", h.Calls[1].Url);
    }

    [Fact]
    public async Task MoreRowsButNoneSentIsAnErrorNotAnEnd()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/query", """{"exceededTransferLimit":true,"features":[]}""");
        await Assert.ThrowsAsync<PortalException>(() => new PortalQuerySide(Client(h), Item, "Park Signs", 0).IdsShownAsync("x = 1", default));
    }

    [Fact]
    public async Task AnErrorAnswerAndANonListAreErrorsAndARowWithoutAnIdStaysBlank()
    {
        var bad = new FakeHandler().On(HttpMethod.Get, "/query", """{"error":{"code":400,"message":"Unsupported where."}}""");
        var e = await Assert.ThrowsAsync<PortalException>(() => new PortalQuerySide(Client(bad), Item, "Park Signs", 0).IdsShownAsync("x = 1", default));
        Assert.Contains("Unsupported where.", e.Message);
        var nolist = new FakeHandler().On(HttpMethod.Get, "/query", """{"count":3}""");
        await Assert.ThrowsAsync<PortalException>(() => new PortalQuerySide(Client(nolist), Item, "Park Signs", 0).IdsShownAsync("x = 1", default));
        var blank = new FakeHandler().On(HttpMethod.Get, "/query", """{"features":[{"attributes":{"Other":"a"}}]}""");
        Assert.Equal(new[] { "" }, await new PortalQuerySide(Client(blank), Item, "Park Signs", 0).IdsShownAsync("x = 1", default));
    }

    [Fact]
    public async Task CountsComeFromThePortalsOwnCount()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/query", """{"count":7}""");
        Assert.Equal(7, await new PortalQuerySide(Client(h), Item, "Park Signs", 0).CountShownAsync("x = 1", default));
        Assert.Contains("returnCountOnly=true", h.Calls[0].Url);
        var none = new FakeHandler().On(HttpMethod.Get, "/query", """{"features":[]}""");
        await Assert.ThrowsAsync<PortalException>(() => new PortalQuerySide(Client(none), Item, "Park Signs", 0).CountShownAsync("", default));
    }
}
