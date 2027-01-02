using System.Text.Json;
using GratisGIS.Client.Style;

namespace GratisGIS.Client.Tests;

/// <summary>
/// CIM samples are written from the CIM format, not exported from Pro. They show the translator does what it says
/// on these shapes. They must be checked against real <c>layer.GetDefinition().ToJson()</c> output on a PC with Pro.
/// </summary>
public class StyleTests
{
    private const string PointLayer = """
        {"type": "CIMFeatureLayer", "name": "Valves", "minScale": 50000, "maxScale": 1000, "renderer": {"type": "CIMSimpleRenderer", "symbol": {"type": "CIMSymbolReference", "symbol": {"type": "CIMPointSymbol", "symbolLayers": [{"type": "CIMVectorMarker", "enable": true, "size": 8, "markerGraphics": [{"type": "CIMMarkerGraphic", "geometry": {"curveRings": [[[0, 0], {"a": [[0, 0], [0, 0], 0, 1]}]]}, "symbol": {"type": "CIMPolygonSymbol", "symbolLayers": [{"type": "CIMSolidStroke", "enable": true, "width": 1, "color": {"type": "CIMRGBColor", "values": [255, 255, 255, 100]}}, {"type": "CIMSolidFill", "enable": true, "color": {"type": "CIMRGBColor", "values": [230, 0, 0, 100]}}]}}]}]}}}, "labelClasses": [{"type": "CIMLabelClass", "expression": "$feature.VALVE_ID", "expressionEngine": "Arcade", "maplexLabelPlacementProperties": {}, "textSymbol": {"type": "CIMSymbolReference", "symbol": {"type": "CIMTextSymbol", "height": 10, "symbol": {"type": "CIMPolygonSymbol", "symbolLayers": [{"type": "CIMSolidFill", "color": {"type": "CIMRGBColor", "values": [0, 0, 0, 100]}}]}, "haloSize": 1.5, "haloSymbol": {"type": "CIMPolygonSymbol", "symbolLayers": [{"type": "CIMSolidFill", "color": {"type": "CIMRGBColor", "values": [255, 255, 255, 100]}}]}}}, "minimumScale": 10000, "maximumScale": 0, "visibility": true}], "labelVisibility": true, "popupInfo": {"type": "CIMPopupInfo", "title": "Valve {VALVE_ID}", "mediaInfos": [{"type": "CIMTextMediaInfo", "text": "<p>Size {SIZE}</p><script>alert(1)</script>"}]}, "featureTable": {"type": "CIMFeatureTable", "definitionExpression": "STATUS = 'OPEN'"}}
        """;
    private const string UniqueLine = """
        {"type": "CIMFeatureLayer", "name": "Pipes", "renderer": {"type": "CIMUniqueValueRenderer", "fields": ["MATERIAL"], "defaultSymbol": {"type": "CIMSymbolReference", "symbol": {"type": "CIMLineSymbol", "symbolLayers": [{"type": "CIMSolidStroke", "enable": true, "width": 2, "color": {"type": "CIMRGBColor", "values": [150, 150, 150, 100]}}]}}, "groups": [{"type": "CIMUniqueValueGroup", "classes": [{"type": "CIMUniqueValueClass", "label": "PVC", "values": [{"type": "CIMUniqueValue", "fieldValues": ["PVC"]}], "symbol": {"type": "CIMSymbolReference", "symbol": {"type": "CIMLineSymbol", "symbolLayers": [{"type": "CIMSolidStroke", "enable": true, "width": 3, "color": {"type": "CIMRGBColor", "values": [0, 0, 255, 100]}}]}}}, {"type": "CIMUniqueValueClass", "label": "Cast iron", "values": [{"type": "CIMUniqueValue", "fieldValues": ["CI"]}], "symbol": {"type": "CIMSymbolReference", "symbol": {"type": "CIMLineSymbol", "symbolLayers": [{"type": "CIMSolidStroke", "enable": true, "width": 3, "color": {"type": "CIMRGBColor", "values": [200, 0, 0, 100]}, "effects": [{"type": "CIMGeometricEffectDashes", "dashTemplate": [4, 3], "lineDashEnding": "NoConstraint"}]}]}}}]}]}}
        """;
    private const string GradedPolygon = """
        {"type": "CIMFeatureLayer", "name": "Parcels", "renderer": {"type": "CIMClassBreaksRenderer", "field": "AREA", "minimumBreak": 0, "breaks": [{"type": "CIMClassBreak", "upperBound": 100, "label": "0 - 100", "symbol": {"type": "CIMSymbolReference", "symbol": {"type": "CIMPolygonSymbol", "symbolLayers": [{"type": "CIMSolidFill", "color": {"type": "CIMRGBColor", "values": [255, 255, 200, 100]}}]}}}, {"type": "CIMClassBreak", "upperBound": 500, "label": "100 - 500", "symbol": {"type": "CIMSymbolReference", "symbol": {"type": "CIMPolygonSymbol", "symbolLayers": [{"type": "CIMSolidFill", "color": {"type": "CIMRGBColor", "values": [200, 100, 50, 100]}}]}}}]}}
        """;
    private const string PlainPolygon = """
        {"type": "CIMFeatureLayer", "name": "Plain", "renderer": {"type": "CIMSimpleRenderer", "symbol": {"type": "CIMSymbolReference", "symbol": {"type": "CIMPolygonSymbol", "symbolLayers": [{"type": "CIMSolidFill", "color": {"type": "CIMRGBColor", "values": [10, 20, 30, 50]}}]}}}}
        """;

    private static string Str(object? o) => JsonSerializer.Serialize(o);
    private static void AssertSaid(StyleTranslation t, Fit fit, string area, string contains) =>
        Assert.True(t.Report.Any(r => r.Fit == fit && r.Area == area && r.Detail.Contains(contains, StringComparison.Ordinal)),
            $"No {fit} line for {area} with '{contains}'. Report: {string.Join(" | ", t.Report.Select(r => r.Fit + " " + r.Area + ": " + r.Detail))}");

    [Fact]
    public void ASimplePointCarriesItsColorSizeAndOutline()
    {
        var t = CimStyle.Translate(PointLayer);
        var p = (Dictionary<string, object?>)t.Style["point"]!;
        Assert.Equal("#e60000", p["color"]);
        Assert.Equal("#ffffff", p["strokeColor"]);
        Assert.Equal(5.33, (double)p["radius"]!, 2);   // 8 pt across is 10.67 px, so a radius of 5.33
        Assert.Equal("simple", t.Renderer["kind"]);
    }

    [Fact]
    public void LabelsCarryTheFieldTheSizeTheColorAndTheHalo()
    {
        var t = CimStyle.Translate(PointLayer);
        Assert.Equal(true, t.Labels["enabled"]);
        Assert.Equal("{{VALVE_ID}}", t.Labels["template"]);
        Assert.Equal(13.3, (double)t.Labels["size"]!, 1);   // 10 pt
        Assert.Equal("#000000", t.Labels["color"]);
        Assert.Equal("#ffffff", t.Labels["haloColor"]);
        AssertSaid(t, Fit.Approximated, "Labels", "Maplex");
    }

    [Fact]
    public void ScaleRangesBecomeZoomLevelsAndAMissingLimitStaysOpen()
    {
        var t = CimStyle.Translate(PointLayer);
        Assert.InRange(t.MinZoom!.Value, 11.9, 12.2);   // 1:50,000 at 40N
        Assert.InRange(t.MaxZoom!.Value, 17.5, 17.9);   // 1:1,000
        Assert.InRange(t.LabelsMinZoom!.Value, 14.2, 14.6); // 1:10,000
        Assert.Null(t.LabelsMaxZoom);
        AssertSaid(t, Fit.Approximated, "Scale range", "zoom level");
    }

    [Fact]
    public void ThePopupBecomesATemplateAndScriptsAreRemovedAndSaid()
    {
        var t = CimStyle.Translate(PointLayer);
        Assert.True(t.PopupConfigured);
        Assert.Equal("template", t.Popup["mode"]);
        Assert.Equal("Valve {{VALVE_ID}}", t.Popup["titleTemplate"]);
        var body = (string)t.Popup["bodyTemplate"]!;
        Assert.Contains("{{SIZE}}", body);
        Assert.DoesNotContain("script", body, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("alert", body, StringComparison.OrdinalIgnoreCase);
        AssertSaid(t, Fit.NotCarried, "Pop-up", "Scripts");
    }

    [Fact]
    public void ADefinitionQueryIsNamedAsNotCarriedWithItsText()
    {
        var t = CimStyle.Translate(PointLayer);
        AssertSaid(t, Fit.NotCarried, "Filter", "STATUS = 'OPEN'");
    }

    [Fact]
    public void TheFilterNoteSaysWhatTheLayerOnThePortalHolds()
    {
        string Note(bool? uploaded) => CimStyle.Translate(PointLayer, 40, uploaded).Report.Single(r => r.Area == "Filter").Detail;
        Assert.Contains("Only the features that match it were uploaded, so the portal layer holds just those.", Note(true));
        Assert.Contains("already on the portal, which holds every feature", Note(false));
        Assert.DoesNotContain("holds", Note(null));
        Assert.DoesNotContain("every feature", Note(true));
        Assert.Equal(Fit.Approximated, CimStyle.Translate(PointLayer, 40, true).Report.Single(r => r.Area == "Filter").Fit);
        Assert.Equal(Fit.NotCarried, CimStyle.Translate(PointLayer, 40, false).Report.Single(r => r.Area == "Filter").Fit);
    }

    [Fact]
    public void UniqueValuesKeepTheFieldTheValuesAndTheColors()
    {
        var t = CimStyle.Translate(UniqueLine);
        Assert.Equal("unique-values", t.Renderer["kind"]);
        Assert.Equal("MATERIAL", t.Renderer["field"]);
        var cats = (List<object?>)t.Renderer["categories"]!;
        Assert.Equal(2, cats.Count);
        Assert.Equal(("PVC", "#0000ff"), (((Dictionary<string, object?>)cats[0]!)["value"], ((Dictionary<string, object?>)cats[0]!)["color"]));
        Assert.Equal(("CI", "#c80000"), (((Dictionary<string, object?>)cats[1]!)["value"], ((Dictionary<string, object?>)cats[1]!)["color"]));
    }

    [Fact]
    public void LineClassesThatDifferOnlyInWidthOrDashAreSaidToBeApproximated()
    {
        var t = CimStyle.Translate(UniqueLine);
        AssertSaid(t, Fit.Approximated, "Symbols", "width or dash");
    }

    [Fact]
    public void ClassBreaksKeepTheStopsAndOneMoreColorThanStops()
    {
        var t = CimStyle.Translate(GradedPolygon);
        Assert.Equal("class-breaks", t.Renderer["kind"]);
        Assert.Equal("AREA", t.Renderer["field"]);
        Assert.Equal(new[] { 100.0 }, ((IEnumerable<object?>)t.Renderer["stops"]!).Select(Convert.ToDouble).ToArray());
        var colors = ((IEnumerable<object?>)t.Renderer["colors"]!).Select(c => (string)c!).ToArray();
        Assert.Equal(new[] { "#ffffc8", "#c86432" }, colors);
        Assert.Equal(((IEnumerable<object?>)t.Renderer["stops"]!).Count() + 1, colors.Length);
        AssertSaid(t, Fit.Approximated, "Symbols", "upper limit");
    }

    [Fact]
    public void ALayerWithNoCustomPopupKeepsProsDefaultOfAllFields()
    {
        var t = CimStyle.Translate(PlainPolygon);
        Assert.False(t.PopupConfigured);
        Assert.Equal(true, t.Popup["enabled"]);
        Assert.Equal("all", t.Popup["mode"]);
        AssertSaid(t, Fit.Carried, "Pop-up", "default pop-up");
    }

    [Fact]
    public void PopupsAreOffOnlyWhenThePersonTurnedThemOffInPro()
    {
        var off = CimStyle.Translate("""{"type":"CIMFeatureLayer","showPopups":false}""");
        Assert.Equal(false, off.Popup["enabled"]);
        AssertSaid(off, Fit.Carried, "Pop-up", "turned off in Pro");
    }

    [Fact]
    public void AFillKeepsItsColorAndTransparency()
    {
        var poly = (Dictionary<string, object?>)CimStyle.Translate(PlainPolygon).Style["polygon"]!;
        Assert.Equal("#0a141e", poly["fillColor"]);
        Assert.Equal(0.5, (double)poly["fillOpacity"]!, 3);
    }

    [Theory]
    [InlineData("""{"type":"CIMRGBColor","values":[255,0,0,100]}""", "#ff0000", 1.0)]
    [InlineData("""{"type":"CIMRGBColor","values":[0,128,255,50]}""", "#0080ff", 0.5)]
    [InlineData("""{"type":"CIMGrayColor","values":[128,100]}""", "#808080", 1.0)]
    [InlineData("""{"type":"CIMCMYKColor","values":[0,100,100,0,100]}""", "#ff0000", 1.0)]
    [InlineData("""{"type":"CIMHSVColor","values":[120,100,100,100]}""", "#00ff00", 1.0)]
    public void ColorsAreReadFromEveryKindProUses(string json, string hex, double opacity)
    {
        using var doc = JsonDocument.Parse(json);
        var c = CimStyle.ReadColor(doc.RootElement);
        Assert.Equal((hex, opacity), (c!.Value.Hex, c.Value.Opacity));
    }

    [Fact]
    public void AColorItCannotReadIsNullNotBlack()
    {
        using var doc = JsonDocument.Parse("""{"type":"CIMSpotColor","values":[1,2,3]}""");
        Assert.Null(CimStyle.ReadColor(doc.RootElement));
    }

    [Theory]
    [InlineData("$feature.NAME", "Arcade", "{{NAME}}")]
    [InlineData("[NAME]", "VBScript", "{{NAME}}")]
    [InlineData("!NAME!", "Python", "{{NAME}}")]
    public void SimpleLabelExpressionsBecomeTemplates(string expression, string engine, string expected)
    {
        Assert.Equal(expected, CimStyle.ExpressionToTemplate(expression, engine, out var exact));
        Assert.True(exact);
    }

    [Fact]
    public void ARealExpressionIsNotPretendedTo()
    {
        var template = CimStyle.ExpressionToTemplate("Upper($feature.NAME) + Round($feature.SIZE)", "Arcade", out var exact);
        Assert.True(template is null || !exact);
    }

    [Fact]
    public void UnreadableOrEmptyInputDoesNotThrowAndKeepsDefaults()
    {
        var t = CimStyle.Translate("""{"type":"CIMFeatureLayer","name":"Empty"}""");
        Assert.Equal("simple", t.Renderer["kind"]);
        Assert.False(t.PopupConfigured);
        Assert.Null(t.MinZoom);
    }

    private static string Layer(string extra) => "{\"type\":\"CIMFeatureLayer\"," + extra + "}";

    [Fact]
    public void BrokenOrOddCimNeverThrows()
    {
        foreach (var json in new[]
        {
            "not json", "[]", "null", "{}",
            Layer("\"renderer\":{\"type\":5,\"fields\":[3],\"groups\":[{\"classes\":[{\"label\":null,\"values\":[{\"fieldValues\":[7]}],\"symbol\":{\"type\":\"CIMSymbolReference\",\"symbol\":{\"type\":\"CIMLineSymbol\",\"symbolLayers\":[{\"type\":\"CIMSolidStroke\",\"width\":\"wide\",\"color\":{\"type\":\"CIMRGBColor\",\"values\":[\"a\"]}}]}}}]}]}"),
            Layer("\"labelVisibility\":true,\"labelClasses\":[{\"expression\":42,\"expressionEngine\":null,\"name\":7,\"minimumScale\":\"x\"}]"),
            Layer("\"popupInfo\":{\"title\":12,\"mediaInfos\":[{\"type\":null,\"text\":5},{\"type\":\"CIMTableMediaInfo\",\"fields\":[1,null,{\"name\":3}]}]}"),
            Layer("\"minScale\":\"far\",\"maxScale\":null,\"featureTable\":{\"definitionExpression\":9}"),
        })
        {
            var t = CimStyle.Translate(json);
            Assert.NotNull(t.Style);
            Assert.NotNull(t.Renderer);
        }
    }

    [Fact]
    public void ACimThatCannotBeReadGivesDefaultsAndOneLineSayingSo()
    {
        var t = CimStyle.Translate("not json");
        Assert.Equal("simple", t.Renderer["kind"]);
        Assert.Contains(t.Report, r => r.Fit == Fit.NotCarried && r.Detail.Contains("could not be read"));
    }

    [Fact]
    public void ATableInAPopupBecomesOneLinePerRowAndIsNotReportedAsCarried()
    {
        var t = CimStyle.Translate(Layer("\"popupInfo\":{\"title\":\"T\",\"mediaInfos\":[{\"type\":\"CIMTextMediaInfo\",\"text\":\"<table style='x'><tr><td><b>Size</b></td><td>{SIZE}</td></tr><tr><td>Owner</td><td>{OWNER}</td></tr></table>\"}]}"));
        var body = (string)t.Popup["bodyTemplate"]!;
        Assert.Equal("Size: {{SIZE}}<br>Owner: {{OWNER}}<br>", body);
        AssertSaid(t, Fit.Approximated, "Pop-up", "tables became one line per row");
        Assert.DoesNotContain(t.Report, r => r.Fit == Fit.Carried && r.Detail.Contains("came across as a template"));
    }

    [Fact]
    public void FontsStylesAndImagesAreRemovedAndSaidAndOnlyTheAllowedTagsRemain()
    {
        var t = CimStyle.Translate(Layer("\"popupInfo\":{\"mediaInfos\":[{\"type\":\"CIMTextMediaInfo\",\"text\":\"<div style='color:red'><font size='3'>Hi {NAME}</font><img src='http://x/y.png'><a href='https://example.org/a' onclick='z()'>link</a><u>under</u></div>\"}]}"));
        var body = (string)t.Popup["bodyTemplate"]!;
        Assert.Equal("<div>Hi {{NAME}}<a href=\"https://example.org/a\">link</a>under</div>", body);
        AssertSaid(t, Fit.Approximated, "Pop-up", "styles were removed");
        AssertSaid(t, Fit.Approximated, "Pop-up", "<img>");
    }

    [Fact]
    public void AJavascriptLinkIsNotKept()
    {
        var t = CimStyle.Translate(Layer("\"popupInfo\":{\"mediaInfos\":[{\"type\":\"CIMTextMediaInfo\",\"text\":\"<a href='javascript:alert(1)'>x</a>\"}]}"));
        Assert.DoesNotContain("javascript", (string)t.Popup["bodyTemplate"]!, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void PlainTextWithLineBreaksKeepsThemAndHtmlWithLayoutDoesNot()
    {
        var plain = CimStyle.Translate(Layer("\"popupInfo\":{\"mediaInfos\":[{\"type\":\"CIMTextMediaInfo\",\"text\":\"Line one {A}\\nLine two {B}\"}]}"));
        Assert.Equal("Line one {{A}}<br>Line two {{B}}", plain.Popup["bodyTemplate"]);
        var html = CimStyle.Translate(Layer("\"popupInfo\":{\"mediaInfos\":[{\"type\":\"CIMTextMediaInfo\",\"text\":\"<p>One</p>\\n<p>Two</p>\"}]}"));
        Assert.Equal("<p>One</p> <p>Two</p>", html.Popup["bodyTemplate"]);
    }

    [Fact]
    public void AnHslColorIsRead()
    {
        using var doc = JsonDocument.Parse("""{"type":"CIMHSLColor","values":[0,100,50,100]}""");
        Assert.Equal(("#ff0000", 1.0), (CimStyle.ReadColor(doc.RootElement)!.Value.Hex, CimStyle.ReadColor(doc.RootElement)!.Value.Opacity));
    }

    [Fact]
    public void AColorTypeItCannotReadIsSaidNotSilentlyReplaced()
    {
        var t = CimStyle.Translate(Layer("\"renderer\":{\"type\":\"CIMSimpleRenderer\",\"symbol\":{\"type\":\"CIMSymbolReference\",\"symbol\":{\"type\":\"CIMPolygonSymbol\",\"symbolLayers\":[{\"type\":\"CIMSolidFill\",\"color\":{\"type\":\"CIMSpotColor\",\"values\":[1,2,3]}}]}}}"));
        AssertSaid(t, Fit.NotCarried, "Symbols", "CIMSpotColor");
    }

    [Fact]
    public void AClassThatCannotBeCarriedIsNamedNotSkippedInSilence()
    {
        const string cls = "{\"type\":\"CIMUniqueValueClass\",\"label\":\"L\",\"values\":[{\"fieldValues\":[\"V\"]}],\"symbol\":{\"type\":\"CIMSymbolReference\",\"symbol\":{\"type\":\"CIMPolygonSymbol\",\"symbolLayers\":[{\"type\":\"CIMSolidFill\",\"color\":{\"type\":\"CIMRGBColor\",\"values\":[1,2,3,100]}}]}}}";
        string Case(string c) => Layer("\"renderer\":{\"type\":\"CIMUniqueValueRenderer\",\"fields\":[\"F\"],\"groups\":[{\"classes\":[" + cls + "," + c + "]}]}");
        var off = CimStyle.Translate(Case(cls.Replace("\"label\":\"L\"", "\"label\":\"Off\",\"visible\":false").Replace("\"V\"", "\"W\"")));
        AssertSaid(off, Fit.Approximated, "Symbols", "switched off in Pro");
        var nul = CimStyle.Translate(Case(cls.Replace("\"V\"", "\"<Null>\"")));
        AssertSaid(nul, Fit.NotCarried, "Symbols", "<Null>");
        var nosym = CimStyle.Translate(Case("{\"type\":\"CIMUniqueValueClass\",\"label\":\"Gone\",\"values\":[{\"fieldValues\":[\"Z\"]}]}"));
        AssertSaid(nosym, Fit.Approximated, "Symbols", "Gone");
    }

    [Fact]
    public void ClassBreaksSayWhatHappensBelowTheLowestBreak()
    {
        var t = CimStyle.Translate(GradedPolygon.Replace("\"minimumBreak\": 0", "\"minimumBreak\": 10"));
        AssertSaid(t, Fit.Approximated, "Symbols", "below Pro's lowest break (10)");
    }

    [Theory]
    [InlineData("-1.79769313486232E+308")]
    [InlineData("-1.7976931348623157e308")]
    public void NoLowerLimitIsNotSaidAsANumber(string none)
    {
        var t = CimStyle.Translate(GradedPolygon.Replace("\"minimumBreak\": 0", "\"minimumBreak\": " + none));
        Assert.DoesNotContain(t.Report, r => r.Detail.Contains("lowest break"));
    }

    [Fact]
    public void ALabelHaloIsOnlyDrawnWhenProHasAHaloSymbol()
    {
        var withHalo = CimStyle.Translate(PointLayer);
        Assert.True((double)withHalo.Labels["haloWidth"]! > 0);
        var noHalo = CimStyle.Translate(PointLayer.Replace("\"haloSymbol\"", "\"unusedHaloSymbol\""));
        Assert.Equal(0.0, (double)noHalo.Labels["haloWidth"]!);
    }

    [Fact]
    public void TheScaleWithZoomShrinkIsSaid()
    {
        AssertSaid(CimStyle.Translate(PlainPolygon), Fit.Approximated, "Symbols", "shrink as the map is zoomed out");
    }

    [Fact]
    public void TheScaleConversionPinsTheFormulaAtFortyNorth()
    {
        var t = CimStyle.Translate(Layer("\"minScale\":24000"), 40);
        Assert.Equal(13.2, t.MinZoom!.Value, 1);
    }

    [Fact]
    public void ATableInsideATableBecomesAPlainFieldList()
    {
        var t = CimStyle.Translate(Layer("\"popupInfo\":{\"mediaInfos\":[{\"type\":\"CIMTextMediaInfo\",\"text\":\"<table><tr><td>Outer</td><td><table><tr><td>Size</td><td>{SIZE}</td></tr><tr><td>Owner</td><td>{OWNER}</td></tr></table></td></tr></table>\"}]}"));
        Assert.Equal("SIZE: {{SIZE}}<br>OWNER: {{OWNER}}", t.Popup["bodyTemplate"]);
        AssertSaid(t, Fit.Approximated, "Pop-up", "table inside a table");
    }

    [Fact]
    public void ALinkWhoseAddressIsAFieldStaysALinkAndIsSaid()
    {
        var t = CimStyle.Translate(Layer("\"popupInfo\":{\"mediaInfos\":[{\"type\":\"CIMTextMediaInfo\",\"text\":\"<a href='{DOC_URL}' target='_blank'>Report</a> <a href=\\\"https://example.org/x/{ID}\\\">Item</a>\"}]}"));
        Assert.Equal("<a href=\"{{DOC_URL}}\">Report</a> <a href=\"https://example.org/x/{{ID}}\">Item</a>", t.Popup["bodyTemplate"]);
        AssertSaid(t, Fit.Approximated, "Pop-up", "address comes from a field");
    }

    [Fact]
    public void AFieldInAnImageOrAMailLinkAddressStaysAsVisibleTextAndIsNamed()
    {
        var t = CimStyle.Translate(Layer("\"popupInfo\":{\"mediaInfos\":[{\"type\":\"CIMTextMediaInfo\",\"text\":\"<p><a href='mailto:{EMAIL}'>Mail</a> <img src=\\\"{PHOTO}\\\"></p>\"}]}"));
        var body = (string)t.Popup["bodyTemplate"]!;
        Assert.Contains("{{EMAIL}}", body);
        Assert.Contains("{{PHOTO}}", body);
        Assert.Contains("Mail", body);
        Assert.DoesNotContain("href", body);
        AssertSaid(t, Fit.Approximated, "Pop-up", "{PHOTO}");
        AssertSaid(t, Fit.Approximated, "Pop-up", "not a working link");
    }
}
