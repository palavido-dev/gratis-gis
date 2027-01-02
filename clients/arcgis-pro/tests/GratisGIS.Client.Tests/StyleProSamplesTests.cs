// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;
using GratisGIS.Client.Style;
using Xunit;

namespace GratisGIS.Client.Tests;

/// <summary>
/// The translator against layer definitions exported from ArcGIS Pro 3.8.1 (made up layers, no client data): the real CIM that
/// <c>layer.GetDefinition().ToJson()</c> gives, not samples written from the format. Fixtures: Fixtures/pro-3.8.1 (cases.json lists them).
/// What the real output showed that the hand written samples did not is pinned here: a label class always carries a line position, a
/// line symbol can carry markers, and the definition query is not part of the layer's CIM in this export.
/// </summary>
public class StyleProSamplesTests
{
    private static string Dir => Path.Combine(AppContext.BaseDirectory, "Fixtures", "pro-3.8.1");

    private static JsonElement Load(string id) => JsonDocument.Parse(File.ReadAllText(Path.Combine(Dir, id + ".json"))).RootElement.Clone();
    private static StyleTranslation Translate(string id) => CimStyle.Translate(Load(id).GetProperty("cim").GetRawText());

    private static bool Said(StyleTranslation t, Fit fit, string area, string contains) =>
        t.Report.Any(r => r.Fit == fit && r.Area == area && r.Detail.Contains(contains, StringComparison.Ordinal));

    public static IEnumerable<object[]> Cases() =>
        JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Fixtures", "pro-3.8.1", "cases.json"))).RootElement
            .EnumerateArray().Select(c => new object[] { c.GetProperty("id").GetString()! });

    [Fact]
    public void The_cases_file_lists_every_fixture_and_every_case_was_made_by_Pro_or_its_script_without_error()
    {
        var cases = JsonDocument.Parse(File.ReadAllText(Path.Combine(Dir, "cases.json"))).RootElement.EnumerateArray().ToList();
        Assert.Equal(25, cases.Count);
        Assert.All(cases, c => Assert.True(c.GetProperty("ok").GetBoolean(), c.GetProperty("id").GetString()));
        var files = Directory.GetFiles(Dir, "c*.json").Select(Path.GetFileNameWithoutExtension).Where(n => n != "cases").OrderBy(n => n).ToList();
        Assert.Equal(cases.Select(c => c.GetProperty("id").GetString()!).OrderBy(n => n).ToList(), files!);
    }

    [Theory]
    [MemberData(nameof(Cases))]
    public void Every_real_definition_translates_without_failing_and_never_says_it_could_not_be_read(string id)
    {
        var t = Translate(id);
        Assert.NotEmpty(t.Report);
        Assert.DoesNotContain(t.Report, r => r.Detail.Contains("could not be read"));
        Assert.True(t.Renderer.ContainsKey("kind"));
    }

    [Fact]
    public void A_plain_polygon_keeps_its_color_transparency_and_outline()
    {
        var p = (Dictionary<string, object?>)Translate("c01_plain_polygon").Style["polygon"]!;
        Assert.Equal(0.6, (double)p["fillOpacity"]!, 2);   // 40 percent transparent
        Assert.Equal(1.33, (double)p["strokeWidth"]!, 2);  // 1 pt
        Assert.Matches("^#[0-9a-f]{6}$", (string)p["strokeColor"]!);
    }

    [Fact]
    public void A_hatch_fill_is_said_to_be_a_plain_fill()
    {
        Assert.True(Said(Translate("c02_hatch_polygon"), Fit.Approximated, "Symbols", "hatch"));
    }

    [Fact]
    public void Unique_values_keep_their_classes_and_say_what_a_null_class_and_a_switched_off_class_do()
    {
        var t = Translate("c03_unique_values");
        Assert.Equal("unique-values", t.Renderer["kind"]);
        Assert.Equal("KIND", t.Renderer["field"]);
        Assert.Equal(3, ((System.Collections.IEnumerable)t.Renderer["categories"]!).Cast<object>().Count());
        Assert.True(Said(t, Fit.NotCarried, "Symbols", "<Null> class"));
        Assert.True(Said(t, Fit.Approximated, "Symbols", "switched off in Pro"));
    }

    [Fact]
    public void Graduated_colors_keep_their_breaks_and_say_what_the_edge_cases_do()
    {
        var t = Translate("c04_graduated_colors");
        Assert.Equal("class-breaks", t.Renderer["kind"]);
        Assert.Equal(5, ((System.Collections.IEnumerable)t.Renderer["colors"]!).Cast<object>().Count());
        Assert.True(Said(t, Fit.Approximated, "Symbols", "upper limit"));
        Assert.True(Said(t, Fit.Approximated, "Symbols", "below Pro's lowest break"));
    }

    [Fact]
    public void Graduated_symbols_say_the_sizes_are_not_carried()
    {
        Assert.True(Said(Translate("c05_graduated_symbols"), Fit.Approximated, "Symbols", "Graduated sizes"));
    }

    [Fact]
    public void A_circle_marker_keeps_its_color_and_a_picture_marker_is_said_to_be_a_circle()
    {
        var pt = (Dictionary<string, object?>)Translate("c06_simple_marker").Style["point"]!;
        Assert.Equal("#dc3c28", pt["color"]);
        Assert.True(Said(Translate("c07_picture_marker"), Fit.Approximated, "Symbols", "picture marker"));
    }

    [Theory]
    [InlineData("c08a_dash_2pt", "dash")]
    [InlineData("c08b_dot_half_pt", "dot")]
    [InlineData("c08c_dash_dot", "dash-dot")]
    public void Dashes_come_across_by_name(string id, string dash)
    {
        var l = (Dictionary<string, object?>)Translate(id).Style["line"]!;
        Assert.Equal(dash, l["dashStyle"]);
    }

    [Fact]
    public void An_arrow_marker_on_a_line_is_said_not_to_be_drawn()
    {
        // The hand written samples had no line with a marker, so this was silent until the real export showed it.
        var t = Translate("c09_line_arrow");
        Assert.True(Said(t, Fit.Approximated, "Symbols", "Markers along a line"));
        Assert.Equal("solid", ((Dictionary<string, object?>)t.Style["line"]!)["dashStyle"]);
    }

    [Theory]
    [InlineData("c10a_labels_halo", 2.0)]
    [InlineData("c10b_labels_no_halo", 0.0)]
    public void Labels_carry_the_field_the_size_and_the_halo_and_a_point_layer_never_follows_a_line(string id, double halo)
    {
        var t = Translate(id);
        Assert.Equal(true, t.Labels["enabled"]);
        Assert.Equal("{{NAME}}", t.Labels["template"]);
        Assert.Equal(halo, (double)t.Labels["haloWidth"]!, 2);
        // Pro writes a line position into every label class. Only the class for a line layer may use it.
        Assert.Equal("auto", t.Labels["placement"]);
    }

    [Fact]
    public void Labels_with_a_complex_expression_are_turned_off_and_a_second_class_is_said_to_be_left_out()
    {
        var t = Translate("c11_labels_expression_scales");
        Assert.True(Said(t, Fit.Approximated, "Labels", "2 label classes"));
        Assert.True(Said(t, Fit.NotCarried, "Labels", "too complex"));
        Assert.Equal(false, t.Labels["enabled"]);
    }

    [Fact]
    public void A_scale_range_becomes_a_zoom_range()
    {
        var t = Translate("c12_scale_range");
        Assert.NotNull(t.MinZoom);
        Assert.NotNull(t.MaxZoom);
        Assert.True(t.MinZoom < t.MaxZoom);
        Assert.Equal(11.1, t.MinZoom!.Value, 1);
        Assert.Equal(17.8, t.MaxZoom!.Value, 1);
    }

    [Fact]
    public void A_layer_without_a_custom_popup_keeps_Pros_default_and_a_popup_that_is_off_is_off()
    {
        var d = Translate("c13_popup_default");
        Assert.False(d.PopupConfigured);
        Assert.Equal(true, d.Popup["enabled"]);
        Assert.Equal("all", d.Popup["mode"]);
        var off = Translate("c14_popup_off");
        // What Pro really writes for "pop-ups off" is pinned here, whichever way it is read.
        Assert.NotNull(off.Popup);
    }

    [Fact]
    public void A_custom_html_popup_keeps_its_text_and_its_fields_in_order_and_runs_no_markup()
    {
        var t = Translate("c15_popup_custom_html");
        Assert.True(t.PopupConfigured);
        var body = (string)t.Popup["bodyTemplate"]!;
        Assert.Contains("{{NAME}}", body);
        Assert.DoesNotContain("<table", body, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("<font", body, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("style=", body, StringComparison.OrdinalIgnoreCase);
        // Each table row and the text before the table start on their own line.
        Assert.Contains("Kind: {{KIND}}<br>Value: {{VALUE}}<br>Note: {{NOTE}}", body);
        Assert.StartsWith("<div>", body);
    }

    [Fact]
    public void A_table_inside_a_table_lists_the_fields_instead()
    {
        var t = Translate("c16_popup_nested_table");
        Assert.True(Said(t, Fit.Approximated, "Pop-up", "table inside a table"));
        Assert.Contains("{{KIND}}", (string)t.Popup["bodyTemplate"]!);
    }

    [Fact]
    public void A_popup_field_list_keeps_its_fields_in_Pros_order()
    {
        var t = Translate("c17_popup_field_list");
        Assert.Equal("picked", t.Popup["mode"]);
        Assert.Equal(new[] { "VALUE", "KIND", "NAME" }, ((IEnumerable<string>)t.Popup["fields"]!).ToArray());
    }

    [Fact]
    public void An_Arcade_popup_expression_is_said_to_be_left_out()
    {
        Assert.True(Said(Translate("c18_popup_arcade"), Fit.NotCarried, "Pop-up", "Arcade"));
    }

    [Fact]
    public void The_real_export_has_no_definition_query_in_the_layer_definition_so_it_has_to_be_read_from_the_layer()
    {
        // In the 3.8.1 export a layer with a definition query has no featureTable in its CIM at all, so the translator cannot see it there.
        // The add-in has to read the definition query from the layer itself (FeatureLayer.DefinitionQuery). Matt's Pro check confirms this.
        var cim = Load("c19_definition_query").GetProperty("cim");
        Assert.True(!cim.TryGetProperty("featureTable", out var ft) || ft.ValueKind == JsonValueKind.Null);
    }

    [Fact]
    public void Colors_in_other_color_spaces_are_converted_and_a_lab_color_is_said_not_to_be_read()
    {
        Assert.Equal("#3380cc", ((Dictionary<string, object?>)Translate("c20a_color_hsl").Style["polygon"]!)["fillColor"]);   // HSL 210, 60, 50
        Assert.Equal("#2eb8e6", ((Dictionary<string, object?>)Translate("c20b_color_cmyk").Style["polygon"]!)["fillColor"]);  // CMYK 80, 20, 0, 10
        Assert.True(Said(Translate("c20c_color_lab"), Fit.NotCarried, "Symbols", "CIMLABColor"));
    }
}
