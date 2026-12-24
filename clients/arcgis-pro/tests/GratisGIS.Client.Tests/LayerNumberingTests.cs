using System.Text.Json;

namespace GratisGIS.Client.Tests;

public class LayerNumberingTests
{
    private static IReadOnlyList<ServiceLayer> Parse(string json)
    {
        using var doc = JsonDocument.Parse(json);
        return LayerNumbering.Parse(doc.RootElement);
    }

    // Numbers 0 and 2: the layer that had number 1 was removed. Position 1 is "signs", number 2.
    private const string AfterARemoval = """
        {"layers":[{"id":0,"name":"Roads","gratisLayerId":"roads"},{"id":2,"name":"Signs","gratisLayerId":"signs"}],"tables":[]}
        """;

    [Fact]
    public void AfterALayerIsRemovedTheNumberStillFindsItsOwnLayer()
    {
        var layers = Parse(AfterARemoval);
        Assert.Equal("signs", LayerNumbering.LayerIdFor(layers, 2)); // position would have said 1
        Assert.Equal("roads", LayerNumbering.LayerIdFor(layers, 0));
    }

    [Fact]
    public void ANumberThatIsGoneIsNotFoundAndNeverTheFirstOrSamePositionLayer()
    {
        var layers = Parse(AfterARemoval);
        Assert.Null(LayerNumbering.LayerIdFor(layers, 1)); // the removed layer
        Assert.Null(LayerNumbering.LayerIdFor(layers, 5));
        Assert.Null(LayerNumbering.LayerIdFor(layers, -1));
    }

    [Fact]
    public void ReorderedLayersAreFoundByNumberNotByPlace()
    {
        // Listed with the number-1 layer first: place 0 holds number 1.
        var layers = Parse("""
            {"layers":[{"id":1,"name":"Signs","gratisLayerId":"signs"},{"id":0,"name":"Roads","gratisLayerId":"roads"}],"tables":[{"id":2,"name":"Visits","gratisLayerId":"visits"}]}
            """);
        Assert.Equal("roads", LayerNumbering.LayerIdFor(layers, 0));
        Assert.Equal("signs", LayerNumbering.LayerIdFor(layers, 1));
        Assert.Equal("visits", LayerNumbering.LayerIdFor(layers, 2)); // tables are numbered with the layers
        Assert.Equal(new[] { 0, 1, 2 }, layers.Select(l => l.Number));
    }

    [Fact]
    public void ANumberFindsItsLayerAndALayerIdFindsItsNumber()
    {
        var layers = Parse(AfterARemoval);
        Assert.Equal(2, LayerNumbering.NumberFor(layers, "signs"));
        Assert.Null(LayerNumbering.NumberFor(layers, "gone"));
    }

    [Fact]
    public void APortalThatDoesNotNameTheLayerGivesNotFoundNotAGuess()
    {
        var layers = Parse("""{"layers":[{"id":0,"name":"Roads"},{"id":1,"name":"Signs"}],"tables":[]}""");
        Assert.Null(LayerNumbering.LayerIdFor(layers, 0));
        Assert.Null(LayerNumbering.LayerIdFor(layers, 1));
        Assert.Null(LayerNumbering.OnlyLayerId(layers));
    }

    [Fact]
    public void TheOnlyLayerIsFoundOnlyWhenThereIsExactlyOne()
    {
        Assert.Equal("signs", LayerNumbering.OnlyLayerId(Parse("""{"layers":[{"id":3,"name":"Signs","gratisLayerId":"signs"}]}""")));
        Assert.Null(LayerNumbering.OnlyLayerId(Parse(AfterARemoval)));
        Assert.Null(LayerNumbering.OnlyLayerId(Parse("""{"layers":[]}""")));
    }

    [Fact]
    public void ADocumentWithoutLayersIsEmpty() => Assert.Empty(Parse("""{"currentVersion":11.1}"""));

    [Fact]
    public async Task AsksThePortalForTheNumberingOfOneItem()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/FeatureServer/layers", AfterARemoval);
        var client = new PortalClient(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k"));
        var layers = await LayerNumbering.FetchAsync(client, "0f0f0f0f-0000-4000-8000-000000000001", "Park Signs");
        Assert.Equal("signs", LayerNumbering.LayerIdFor(layers, 2));
        Assert.Contains("/api/geoservices/rest/services/Park_Signs_0f0f0f0f-0000-4000-8000-000000000001/FeatureServer/layers?f=json", h.Calls[0].Url);
        Assert.Equal("Bearer k", h.Calls[0].Auth);
    }

    [Fact]
    public async Task APortalErrorBecomesAPlainMessage()
    {
        var h = new FakeHandler().On(HttpMethod.Get, "/FeatureServer/layers", """{"error":{"code":404,"message":"Service not found."}}""");
        var client = new PortalClient(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k"));
        var e = await Assert.ThrowsAsync<PortalException>(() => LayerNumbering.FetchAsync(client, "0f0f0f0f-0000-4000-8000-000000000001", "Park Signs"));
        Assert.Contains("Service not found.", e.Message);
    }

    [Fact]
    public void TheNotFoundMessageNamesTheLayerAndSaysNothingWasChanged() =>
        Assert.Equal("GratisGIS cannot tell which layer \"Signs\" is any more. It may have been removed, or this portal is too old to say. Nothing was changed.", LayerNumbering.NotFoundMessage("Signs"));
}
