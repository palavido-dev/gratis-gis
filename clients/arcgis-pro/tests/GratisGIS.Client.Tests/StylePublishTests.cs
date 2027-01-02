// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Publish;
using GratisGIS.Client.Style;
using Xunit;

namespace GratisGIS.Client.Tests;

public class StylePublishTests
{
    private const string Layer = """
    {"type":"CIMFeatureLayer","minScale":24000,
     "renderer":{"type":"CIMSimpleRenderer","symbol":{"type":"CIMSymbolReference","symbol":{"type":"CIMPolygonSymbol","symbolLayers":[
       {"type":"CIMSolidStroke","width":2,"color":{"type":"CIMRGBColor","values":[10,20,30,100]}},
       {"type":"CIMSolidFill","color":{"type":"CIMRGBColor","values":[200,100,50,100]}}]}}},
     "popupInfo":{"mediaInfos":[{"type":"CIMTextMediaInfo","text":"<b>{NAME}</b>"}]}}
    """;

    private static Dictionary<string, object?> FirstLayer(Dictionary<string, object?> map) =>
        (Dictionary<string, object?>)((List<Dictionary<string, object?>>)map["layers"]!)[0];

    [Fact]
    public void ATranslatedStyleReplacesTheDefaultsInTheMapLayer()
    {
        var t = StyleReport.TranslateSafely(Layer, 40);
        var map = MapBuilder.Build(new[] { new MapBuilder.MapLayer("Parcels", "item-1", "layer-a", true, 1.0, t) }, -105, 40, 12);
        var l = FirstLayer(map);
        Assert.Same(t.Style, l["style"]);
        Assert.Same(t.Popup, l["popup"]);
        Assert.Equal("template", ((Dictionary<string, object?>)l["popup"]!)["mode"]);
        var scale = (Dictionary<string, object?>)l["scale"]!;
        Assert.Equal(13.2, (double)scale["minZoom"]!, 1);
        Assert.Null(scale["maxZoom"]);
    }

    [Fact]
    public void ALayerWithNoTranslationKeepsThePortalDefaults()
    {
        var map = MapBuilder.Build(new[] { new MapBuilder.MapLayer("Parcels", "item-1", "layer-a") }, -105, 40, 12);
        var scale = (Dictionary<string, object?>)FirstLayer(map)["scale"]!;
        Assert.Null(scale["minZoom"]);
        Assert.Equal("simple", ((Dictionary<string, object?>)FirstLayer(map)["renderer"]!)["kind"]);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData("{not json")]
    [InlineData("42")]
    public void StylingNeverThrowsAndSaysWhatItDidInstead(string? json)
    {
        var t = StyleReport.TranslateSafely(json, 40);
        Assert.NotEmpty(t.Report);
        Assert.Contains(t.Report, r => r.Fit == Fit.NotCarried);
        // The result is still a complete layer the portal accepts.
        var map = MapBuilder.Build(new[] { new MapBuilder.MapLayer("L", "i", "k", true, 1.0, t) }, 0, 0, 2);
        Assert.NotNull(FirstLayer(map)["style"]);
    }

    [Fact]
    public void TheReportNamesWhatWasLeftOutAndWhatWasClose()
    {
        var a = StyleReport.TranslateSafely(Layer, 40);
        var b = StyleReport.TranslateSafely("not json", 40);
        var text = StyleReport.Describe(new[] { ("Parcels", a), ("Wells", b) });
        Assert.Contains("Parcels: ", text);
        Assert.Contains("Wells: ", text);
        Assert.Contains("Left out: ", text);
        Assert.Contains("could not be read", text);
        Assert.DoesNotContain("--", text);
    }

    [Fact]
    public void ALayerThatCameAcrossFullyIsSaidInOneLine()
    {
        var t = new StyleTranslation();
        t.Report.Add(new ReportLine("Symbols", Fit.Carried, "x"));
        Assert.Equal("Lakes: everything came across.", StyleReport.Describe(new[] { ("Lakes", t) }));
    }

    private static StyleTranslation With(params Fit[] fits)
    {
        var t = new StyleTranslation();
        foreach (var f in fits) t.Report.Add(new ReportLine("Symbols", f, "x"));
        return t;
    }

    [Fact]
    public void TheSummaryCountsLayersByTheWorstThingThatHappenedToThem()
    {
        var layers = new[] { ("A", With(Fit.Carried)), ("B", With(Fit.Carried, Fit.Approximated)), ("C", With(Fit.Approximated, Fit.NotCarried)), ("D", With()) };
        var s = StyleReport.Summarize(layers);
        Assert.Equal((4, 2, 1, 1), (s.Total, s.Same, s.Adjusted, s.NeedsLook));
        Assert.Equal("4 layers: 2 came across the same, 1 adjusted, 1 needs a look.", s.Headline);
    }

    private static StyleTranslation WithArea(string area, Fit fit)
    {
        var t = new StyleTranslation();
        t.Report.Add(new ReportLine(area, fit, "x"));
        return t;
    }

    [Fact]
    public void TheLineNamesTheLayersThatWereAdjustedAndWhatWasAdjusted()
    {
        var s = StyleReport.Summarize(new[] { ("Parks", WithArea("Symbols", Fit.Approximated)), ("Roads", WithArea("Labels", Fit.Approximated)), ("Trails", With(Fit.Carried)) });
        Assert.Equal("Parks and Roads were adjusted to fit the portal (symbols, labels). The details say how.", s.Line);
        Assert.Equal("Parks was adjusted to fit the portal (symbols). The details say how.", StyleReport.Summarize(new[] { ("Parks", WithArea("Symbols", Fit.Approximated)), ("Trails", With(Fit.Carried)) }).Line);
    }

    [Fact]
    public void TheLineNamesTheLayersThatNeedALookAndCapsLongLists()
    {
        var many = Enumerable.Range(1, 5).Select(i => ($"L{i}", WithArea("Symbols", Fit.NotCarried))).ToArray();
        Assert.Equal("L1, L2, L3 and 2 more need a look.", StyleReport.Summarize(many).Line);
        var mixed = StyleReport.Summarize(new[] { ("A", WithArea("Labels", Fit.NotCarried)), ("B", WithArea("Symbols", Fit.Approximated)) });
        Assert.Equal("A needs a look. B was adjusted to fit the portal (symbols). The details say how.", mixed.Line);
        Assert.Equal("All 2 layers came across as they are.", StyleReport.Summarize(new[] { ("A", With(Fit.Carried)), ("B", With(Fit.Carried)) }).Line);
    }

    [Fact]
    public void LayerGroupsFlattenedOnPublishAreNamed()
    {
        Assert.Equal("", StyleReport.GroupsNote(Array.Empty<string>()));
        Assert.Equal("Layer groups in Pro (Water, Roads) are not carried over. The portal map lists their layers one after another.", StyleReport.GroupsNote(new[] { "Water", "Roads" }));
        Assert.Equal("Layer groups in Pro (Water) are not carried over. Layers added to the portal map go at the top, outside any group. The portal map's own groups are kept.", StyleReport.GroupsNote(new[] { "Water" }, true));
        Assert.Equal("Parks was adjusted to fit the portal (symbols). The details say how.", StyleReport.Summarize(new[] { ("Parks", WithArea("Symbols", Fit.Approximated)), ("Parks", WithArea("Symbols", Fit.Approximated)) }).Line);
        Assert.Contains("and 2 more)", StyleReport.GroupsNote(Enumerable.Range(1, 7).Select(i => "G" + i).ToArray()));
    }

    [Fact]
    public void TheHeadlineHandlesOneLayerAndNoLayers()
    {
        Assert.Equal("1 layer: 1 came across the same.", StyleReport.Summarize(new[] { ("A", With(Fit.Carried)) }).Headline);
        Assert.Equal("No layers.", StyleReport.Summarize(Array.Empty<(string, StyleTranslation)>()).Headline);
        Assert.Contains("2 need a look", StyleReport.Summarize(new[] { ("A", With(Fit.NotCarried)), ("B", With(Fit.NotCarried)) }).Headline);
    }

    [Fact]
    public void ReusedLayersAreNamedAndTheirSavedStyleIsSaidToBeUntouched()
    {
        Assert.Equal("", StyleReport.ReusedNote(Array.Empty<string>()));
        var one = StyleReport.ReusedNote(new[] { "Parcels" });
        Assert.Contains("Parcels", one);
        Assert.Contains("Nothing saved on that layer was changed", one);
        Assert.Contains("those layers", StyleReport.ReusedNote(new[] { "A", "B" }));
    }

    [Fact]
    public void The_report_says_which_layers_were_uploaded_as_new()
    {
        Assert.Equal("", StyleReport.UploadedNote(Array.Empty<string>()));
        var one = StyleReport.UploadedNote(new[] { "ZZ test points" });
        Assert.Contains("Uploaded as new layer: ZZ test points", one);
        Assert.Contains("It is now on the portal", one);
        Assert.Contains("Uploaded as new layers: A, B", StyleReport.UploadedNote(new[] { "A", "B" }));
        var text = StyleReport.FullReport("My map", Array.Empty<(string, StyleTranslation)>(), Array.Empty<string>(), Array.Empty<string>(), new[] { "ZZ test points" });
        Assert.Contains("Uploaded as new layer: ZZ test points", text);
    }

    [Fact]
    public void TheSavedReportHoldsTheHeadlineTheReusedNoteTheNotesAndEveryLayer()
    {
        var layers = new[] { ("Parcels", With(Fit.Approximated)) };
        var text = StyleReport.FullReport("My map", layers, new[] { "Parcels" }, new[] { "Wells: used the layer already on the portal." });
        Assert.StartsWith("GratisGIS publish report: My map", text);
        Assert.Contains("1 layer: 1 adjusted.", text);
        Assert.Contains("Already on the portal and reused: Parcels", text);
        Assert.Contains("Wells: used the layer already on the portal.", text);
        Assert.Contains("Parcels: ", text);
    }
}
