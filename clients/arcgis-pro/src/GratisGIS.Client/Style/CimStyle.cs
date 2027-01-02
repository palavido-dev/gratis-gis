// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace GratisGIS.Client.Style;

/// <summary>How well one thing from a Pro layer came across.</summary>
public enum Fit
{
    /// <summary>Same on the portal.</summary>
    Carried,
    /// <summary>Close, not identical. The detail says how.</summary>
    Approximated,
    /// <summary>Left out. The detail says what, so the person can rebuild it by hand.</summary>
    NotCarried,
}

/// <summary>One line of the report shown to the person after a move or a publish.</summary>
public sealed record ReportLine(string Area, Fit Fit, string Detail);

/// <summary>
/// A Pro layer's symbols, labels, pop-up and scale range, in the portal's own map layer shapes, plus the report.
/// The dictionaries are the JSON the portal stores (<c>style</c>, <c>renderer</c>, <c>labels</c>, <c>popup</c>).
/// </summary>
public sealed class StyleTranslation
{
    public Dictionary<string, object?> Style { get; init; } = CimStyle.DefaultStyle();
    public Dictionary<string, object?> Renderer { get; set; } = new() { ["kind"] = "simple" };
    public Dictionary<string, object?> Labels { get; set; } = CimStyle.DefaultLabels();
    public Dictionary<string, object?> Popup { get; set; } = CimStyle.DefaultPopup();
    /// <summary>True only when the Pro layer has a custom pop-up. A layer without one gets Pro's default, a pop-up listing every field.</summary>
    public bool PopupConfigured { get; set; }
    public double? MinZoom { get; set; }
    public double? MaxZoom { get; set; }
    public double? LabelsMinZoom { get; set; }
    public double? LabelsMaxZoom { get; set; }
    public List<ReportLine> Report { get; } = new();
}

/// <summary>
/// Reads a layer's CIM definition (what Pro gives for <c>layer.GetDefinition().ToJson()</c>) and builds the
/// portal's style, renderer, labels, pop-up and scale range from it. Pure code with no Esri assemblies, so
/// it is tested here against saved CIM samples. Nothing is claimed that is not done: every symbol,
/// label or pop-up part that does not come across exactly is named in the report.
/// </summary>
public static class CimStyle
{
    private const double PxPerPoint = 96.0 / 72.0;

    /// <summary>The string a JSON value holds, or null when it holds anything else. Real CIM has numbers and nulls where text is expected.</summary>
    internal static string? AsText(this JsonElement e) => e.ValueKind == JsonValueKind.String ? e.GetString() : null;

    // Defaults match what a new layer gets from the portal's own editor and from Publish layer today.
    public static Dictionary<string, object?> DefaultStyle() => new()
    {
        ["point"] = new Dictionary<string, object?>
        {
            ["color"] = "#6366f1", ["radius"] = 6.0, ["strokeColor"] = "#ffffff", ["strokeWidth"] = 1.5, ["symbol"] = "circle",
            ["iconName"] = "", ["iconSize"] = 1, ["iconTint"] = true, ["backgroundShape"] = "none", ["backgroundFill"] = "#ffffff",
            ["backgroundStrokeColor"] = "#111827", ["backgroundStrokeWidth"] = 1.5,
        },
        ["line"] = new Dictionary<string, object?> { ["color"] = "#6366f1", ["width"] = 2.0, ["dashStyle"] = "solid", ["cap"] = "round", ["join"] = "round" },
        ["polygon"] = new Dictionary<string, object?>
        {
            ["fillColor"] = "#6366f1", ["fillOpacity"] = 0.25, ["strokeColor"] = "#4338ca", ["strokeWidth"] = 1.5,
            ["strokeDashStyle"] = "solid", ["strokeCap"] = "round", ["strokeJoin"] = "round",
        },
    };

    public static Dictionary<string, object?> DefaultLabels() => new()
    {
        ["enabled"] = false, ["template"] = "", ["size"] = 16, ["color"] = "#111827", ["haloColor"] = "#ffffff", ["haloWidth"] = 2.5,
        ["placement"] = "auto", ["anchor"] = "top", ["offsetX"] = 0, ["offsetY"] = 1.1,
    };

    public static Dictionary<string, object?> DefaultPopup() => new()
    {
        ["enabled"] = true, ["mode"] = "all", ["fields"] = Array.Empty<string>(), ["titleTemplate"] = "", ["bodyTemplate"] = "",
    };

    /// <summary>
    /// Translate one feature layer. <paramref name="layerCimJson"/> is the CIMFeatureLayer JSON. <paramref name="latitudeDeg"/>
    /// is the latitude to convert map scales to zoom levels at (the layer's centre; 40 when unknown).
    /// </summary>
    public static StyleTranslation Translate(string layerCimJson, double latitudeDeg = 40, bool? uploadedNow = null)
    {
        var result = new StyleTranslation();
        var ctx = new Ctx(result) { Uploaded = uploadedNow };
        JsonDocument doc;
        try { doc = JsonDocument.Parse(layerCimJson ?? ""); }
        catch (JsonException)
        {
            ctx.Add("Symbols", Fit.NotCarried, "The layer's definition could not be read. The portal's defaults are used for symbols, labels, pop-up and scale range.");
            return result;
        }
        using (doc)
        {
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                ctx.Add("Symbols", Fit.NotCarried, "The layer's definition could not be read. The portal's defaults are used for symbols, labels, pop-up and scale range.");
                return result;
            }
            // Styling must never make a publish fail: a part that cannot be read goes back to its default and says so.
            Guard(ctx, "Symbols", "symbols", () => ReadRenderer(root, ctx), () => { result.Renderer = new() { ["kind"] = "simple" }; ResetStyle(result); });
            ctx.Add("Symbols", Fit.Approximated, "Sizes are kept, but on the portal markers and lines shrink as the map is zoomed out, unlike Pro's fixed sizes.");
            Guard(ctx, "Labels", "labels", () => ReadLabels(root, ctx, latitudeDeg), () => { result.Labels = DefaultLabels(); result.LabelsMinZoom = null; result.LabelsMaxZoom = null; });
            Guard(ctx, "Pop-up", "pop-up", () => ReadPopup(root, ctx), () => { result.Popup = DefaultPopup(); result.PopupConfigured = false; });
            Guard(ctx, "Scale range", "scale range", () => ReadScale(root, ctx, latitudeDeg), () => { result.MinZoom = null; result.MaxZoom = null; });
            Guard(ctx, "Filter", "filter", () => ReadFilterNote(root, ctx), () => { });
        }
        return result;
    }

    private static void Guard(Ctx ctx, string area, string what, Action read, Action reset)
    {
        try { read(); }
        catch (Exception e) when (e is InvalidOperationException or FormatException or ArgumentException or KeyNotFoundException or OverflowException or InvalidCastException)
        {
            reset();
            ctx.Add(area, Fit.NotCarried, $"The layer's {what} could not be read. The portal's defaults are used.");
        }
    }

    private static void ResetStyle(StyleTranslation t)
    {
        var d = DefaultStyle();
        foreach (var k in d.Keys) t.Style[k] = d[k];
    }

    // ==========================================================
    // Colors

    /// <summary>A CIM color as <c>#rrggbb</c> and an opacity from 0 to 1, or null for a color it cannot read.</summary>
    public static (string Hex, double Opacity)? ReadColor(JsonElement color)
    {
        if (color.ValueKind != JsonValueKind.Object || !color.TryGetProperty("values", out var v) || v.ValueKind != JsonValueKind.Array) return null;
        var n = v.EnumerateArray().Select(e => e.ValueKind == JsonValueKind.Number ? e.GetDouble() : 0).ToArray();
        var type = color.TryGetProperty("type", out var t) ? t.AsText() : null;
        double r, g, b, a = 100;
        switch (type)
        {
            case "CIMRGBColor" when n.Length >= 3:
                (r, g, b) = (n[0], n[1], n[2]);
                if (n.Length > 3) a = n[3];
                break;
            case "CIMGrayColor" when n.Length >= 1:
                (r, g, b) = (n[0], n[0], n[0]);
                if (n.Length > 1) a = n[1];
                break;
            case "CIMHSVColor" when n.Length >= 3:
                (r, g, b) = HsvToRgb(n[0], n[1] / 100, n[2] / 100);
                if (n.Length > 3) a = n[3];
                break;
            case "CIMHSLColor" when n.Length >= 3:
                (r, g, b) = HslToRgb(n[0], n[1] / 100, n[2] / 100);
                if (n.Length > 3) a = n[3];
                break;
            case "CIMCMYKColor" when n.Length >= 4:
                (r, g, b) = (255 * (1 - n[0] / 100) * (1 - n[3] / 100), 255 * (1 - n[1] / 100) * (1 - n[3] / 100), 255 * (1 - n[2] / 100) * (1 - n[3] / 100));
                if (n.Length > 4) a = n[4];
                break;
            default:
                return null;
        }
        static int B(double x) => (int)Math.Round(Math.Clamp(x, 0, 255));
        return ($"#{B(r):x2}{B(g):x2}{B(b):x2}", Math.Round(Math.Clamp(a, 0, 100) / 100, 3));
    }

    private static (double, double, double) HslToRgb(double h, double s, double l)
    {
        var v = l + s * Math.Min(l, 1 - l);
        var sv = v == 0 ? 0 : 2 * (1 - l / v);
        return HsvToRgb(h, sv, v);
    }

    private static (double, double, double) HsvToRgb(double h, double s, double v)
    {
        h = ((h % 360) + 360) % 360;
        var c = v * s;
        var x = c * (1 - Math.Abs(h / 60 % 2 - 1));
        var m = v - c;
        var (r, g, b) = h switch
        {
            < 60 => (c, x, 0.0),
            < 120 => (x, c, 0.0),
            < 180 => (0.0, c, x),
            < 240 => (0.0, x, c),
            < 300 => (x, 0.0, c),
            _ => (c, 0.0, x),
        };
        return ((r + m) * 255, (g + m) * 255, (b + m) * 255);
    }

    // ==========================================================
    // Symbols

    /// <summary>What one Pro symbol says that the portal can use.</summary>
    private sealed class Sym
    {
        public string Kind = "";           // point, line, polygon
        public (string Hex, double Opacity)? Fill;
        public (string Hex, double Opacity)? Stroke;
        public double? StrokeWidthPx;
        public double? RadiusPx;
        public string? Dash;
        public bool Picture;
        public bool NonSolidFill;
        public int FillLayers, StrokeLayers;
        public bool MarkerNotCircle;
        /// <summary>A line symbol that also draws markers (an arrow, ticks) along or at the end of the line. They are not drawn on the portal.</summary>
        public bool LineMarkers;
        public bool StrokeTransparent;
        public List<string> Notes = new();
        public List<string> ColorNotes = new();
    }

    private static string ColorTypeName(JsonElement color) =>
        color.ValueKind == JsonValueKind.Object && color.TryGetProperty("type", out var t) && t.AsText() is { Length: > 0 } n ? n : "an unknown type";

    private static Sym? ReadSymbol(JsonElement symbolOrRef)
    {
        var s = symbolOrRef;
        if (s.ValueKind != JsonValueKind.Object) return null;
        if (s.TryGetProperty("symbol", out var inner) && inner.ValueKind == JsonValueKind.Object && (!s.TryGetProperty("symbolLayers", out _))) s = inner;
        var type = s.TryGetProperty("type", out var t) ? t.AsText() : null;
        var sym = new Sym { Kind = type switch { "CIMPointSymbol" => "point", "CIMLineSymbol" => "line", "CIMPolygonSymbol" => "polygon", _ => "" } };
        if (sym.Kind == "" || !s.TryGetProperty("symbolLayers", out var layers) || layers.ValueKind != JsonValueKind.Array) return null;
        foreach (var layer in layers.EnumerateArray())
        {
            if (layer.TryGetProperty("enable", out var en) && en.ValueKind == JsonValueKind.False) continue;
            var lt = layer.TryGetProperty("type", out var ltt) ? ltt.AsText() : null;
            switch (lt)
            {
                case "CIMSolidFill":
                    sym.FillLayers++;
                    if (sym.Fill is null && layer.TryGetProperty("color", out var fc)) { sym.Fill = ReadColor(fc); if (sym.Fill is null) sym.ColorNotes.Add(ColorTypeName(fc)); }
                    break;
                case "CIMSolidStroke":
                    sym.StrokeLayers++;
                    if (sym.Stroke is null)
                    {
                        if (layer.TryGetProperty("color", out var sc)) { sym.Stroke = ReadColor(sc); if (sym.Stroke is null) sym.ColorNotes.Add(ColorTypeName(sc)); }
                        if (layer.TryGetProperty("width", out var w) && w.ValueKind == JsonValueKind.Number) sym.StrokeWidthPx = Math.Round(w.GetDouble() * PxPerPoint, 2);
                        sym.Dash = ReadDash(layer);
                        if (sym.Stroke is { Opacity: < 1 }) sym.StrokeTransparent = true;
                    }
                    break;
                case "CIMHatchFill":
                case "CIMGradientFill":
                case "CIMPictureFill":
                case "CIMProcedural":
                    sym.NonSolidFill = true;
                    break;
                case "CIMPictureMarker" or "CIMVectorMarker" when sym.Kind == "line":
                    sym.LineMarkers = true;
                    break;
                case "CIMPictureMarker":
                    sym.Picture = true;
                    if (layer.TryGetProperty("size", out var ps) && ps.ValueKind == JsonValueKind.Number) sym.RadiusPx ??= Math.Round(ps.GetDouble() / 2 * PxPerPoint, 2);
                    break;
                case "CIMVectorMarker":
                    ReadVectorMarker(layer, sym);
                    break;
                default:
                    sym.Notes.Add(lt ?? "an unnamed symbol layer");
                    break;
            }
        }
        return sym;
    }

    private static void ReadVectorMarker(JsonElement marker, Sym sym)
    {
        if (marker.TryGetProperty("size", out var size) && size.ValueKind == JsonValueKind.Number) sym.RadiusPx = Math.Round(size.GetDouble() / 2 * PxPerPoint, 2);
        if (!marker.TryGetProperty("markerGraphics", out var graphics) || graphics.ValueKind != JsonValueKind.Array) return;
        foreach (var g in graphics.EnumerateArray())
        {
            if (g.TryGetProperty("geometry", out var geo) && geo.ValueKind == JsonValueKind.Object && !geo.TryGetProperty("curveRings", out _)) sym.MarkerNotCircle = true;
            if (!g.TryGetProperty("symbol", out var gs)) continue;
            var inner = ReadSymbol(gs);
            if (inner is null) continue;
            sym.Fill ??= inner.Fill;
            if (sym.Stroke is null && inner.Stroke is not null)
            {
                sym.Stroke = inner.Stroke;
                sym.StrokeWidthPx = inner.StrokeWidthPx;
            }
            break;
        }
    }

    /// <summary>The portal's dash name for a stroke with a dash effect, or null for a solid line.</summary>
    private static string? ReadDash(JsonElement strokeLayer)
    {
        if (!strokeLayer.TryGetProperty("effects", out var fx) || fx.ValueKind != JsonValueKind.Array) return null;
        foreach (var e in fx.EnumerateArray())
        {
            if (!e.TryGetProperty("type", out var t) || t.AsText() != "CIMGeometricEffectDashes") continue;
            if (!e.TryGetProperty("dashTemplate", out var tpl) || tpl.ValueKind != JsonValueKind.Array) return "dash";
            var d = tpl.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.Number).Select(x => x.GetDouble()).ToArray();
            if (d.Length == 0) return "dash";
            var width = strokeLayer.TryGetProperty("width", out var w) && w.ValueKind == JsonValueKind.Number ? Math.Max(w.GetDouble(), 0.1) : 1;
            if (d.Length >= 4) return d.Length >= 6 ? "dash-dot-dot" : "dash-dot";
            var dash = d[0]; // dash templates are in points, as the stroke width is
            if (dash <= width * 1.2) return "dot";
            return dash < 4 * width ? "short-dash" : dash > 8 * width ? "long-dash" : "dash";
        }
        return null;
    }

    // ==========================================================
    // Renderers

    private sealed class Ctx
    {
        public readonly StyleTranslation R;
        private readonly HashSet<string> _seen = new();
        public Ctx(StyleTranslation r) => R = r;
        /// <summary>True when the layer is uploaded by this publish, false when it was already on the portal, null when not known.</summary>
        public bool? Uploaded { get; init; }
        public void Add(string area, Fit fit, string detail)
        {
            if (_seen.Add($"{area}|{fit}|{detail}")) R.Report.Add(new ReportLine(area, fit, detail));
        }
    }

    private static void ReadRenderer(JsonElement layer, Ctx ctx)
    {
        if (!layer.TryGetProperty("renderer", out var rend) || rend.ValueKind != JsonValueKind.Object)
        {
            ctx.Add("Symbols", Fit.Approximated, "The layer has no renderer, so the portal's default symbol is used.");
            return;
        }
        var type = rend.TryGetProperty("type", out var t) ? t.AsText() : null;
        switch (type)
        {
            case "CIMSimpleRenderer":
                {
                    var sym = rend.TryGetProperty("symbol", out var s) ? ReadSymbol(s) : null;
                    if (sym is null) ctx.Add("Symbols", Fit.Approximated, "The symbol could not be read, so the portal's default symbol is used.");
                    else ApplySymbol(sym, ctx, "Symbol");
                    break;
                }
            case "CIMUniqueValueRenderer":
                ReadUniqueValues(rend, ctx);
                break;
            case "CIMClassBreaksRenderer":
                ReadClassBreaks(rend, ctx);
                break;
            default:
                ctx.Add("Symbols", Fit.NotCarried, $"{Describe(type)} is not available on the portal. The layer is drawn with one symbol in the portal's default color.");
                break;
        }
    }

    private static string Describe(string? type) => type switch
    {
        "CIMProportionalRenderer" => "Proportional symbols (size by value)",
        "CIMHeatMapRenderer" => "A heat map",
        "CIMDotDensityRenderer" => "Dot density",
        "CIMRepresentationRenderer" => "Cartographic representations",
        "CIMChartRenderer" => "Chart symbols",
        "CIMBiUniqueValueRenderer" => "A bivariate renderer",
        "CIMTemporalRenderer" => "A temporal renderer",
        "CIMStretchRenderer" => "A raster renderer",
        _ => $"The renderer {type ?? "(unnamed)"}",
    };

    /// <summary>Put one symbol's look into the layer-level style, and report what did not come across.</summary>
    private static void ApplySymbol(Sym sym, Ctx ctx, string what)
    {
        var style = ctx.R.Style;
        var area = "Symbols";
        if (sym.Picture)
            ctx.Add(area, Fit.Approximated, "A picture marker is drawn as a plain circle. Picture markers are not carried yet.");
        if (sym.MarkerNotCircle)
            ctx.Add(area, Fit.Approximated, "A marker shape other than a circle is drawn as a circle.");
        if (sym.LineMarkers)
            ctx.Add(area, Fit.Approximated, "Markers along a line, such as an arrow at its end, are not drawn. The line is drawn without them.");
        if (sym.NonSolidFill)
            ctx.Add(area, Fit.Approximated, "A hatch, gradient or picture fill is drawn as a plain fill in its main color.");
        if (sym.FillLayers > 1 || sym.StrokeLayers > 1)
            ctx.Add(area, Fit.Approximated, "A symbol with several fill or outline layers is drawn with the top fill and the top outline only.");
        foreach (var n in sym.Notes) ctx.Add(area, Fit.NotCarried, $"A symbol layer of type {n} is left out.");
        foreach (var n in sym.ColorNotes) ctx.Add(area, Fit.NotCarried, $"A color of type {n} is not read. The portal's default color is used for it.");
        if (sym.StrokeTransparent) ctx.Add(area, Fit.Approximated, "Outline transparency is not carried. The outline is drawn solid.");

        switch (sym.Kind)
        {
            case "point":
                {
                    var p = (Dictionary<string, object?>)style["point"]!;
                    if (sym.Fill is { } f) p["color"] = f.Hex;
                    if (sym.RadiusPx is { } r && r > 0) p["radius"] = r;
                    if (sym.Stroke is { } so) p["strokeColor"] = so.Hex;
                    if (sym.StrokeWidthPx is { } sw) p["strokeWidth"] = sw;
                    if (sym.Fill is { Opacity: < 1 }) ctx.Add(area, Fit.Approximated, "Marker transparency is not carried. The marker is drawn solid.");
                    break;
                }
            case "line":
                {
                    var l = (Dictionary<string, object?>)style["line"]!;
                    if (sym.Stroke is { } c) l["color"] = c.Hex;
                    if (sym.StrokeWidthPx is { } w) l["width"] = w;
                    if (sym.Dash is { } d) l["dashStyle"] = d;
                    if (sym.Stroke is { Opacity: < 1 }) ctx.Add(area, Fit.Approximated, "Line transparency is not carried. The line is drawn solid.");
                    break;
                }
            case "polygon":
                {
                    var g = (Dictionary<string, object?>)style["polygon"]!;
                    if (sym.Fill is { } f)
                    {
                        g["fillColor"] = f.Hex;
                        g["fillOpacity"] = f.Opacity;
                    }
                    else if (!sym.NonSolidFill)
                    {
                        // No fill at all: an outline-only polygon.
                        g["fillOpacity"] = 0.0;
                    }
                    if (sym.Stroke is { } c) g["strokeColor"] = c.Hex;
                    else g["strokeWidth"] = 0.0;
                    if (sym.StrokeWidthPx is { } w) g["strokeWidth"] = w;
                    if (sym.Dash is { } d) g["strokeDashStyle"] = d;
                    break;
                }
        }
        _ = what;
    }

    /// <summary>The main color of a class symbol, by what kind of symbol it is.</summary>
    private static string? ClassColor(Sym sym) => sym.Kind switch
    {
        "line" => sym.Stroke?.Hex,
        "point" => sym.Fill?.Hex ?? sym.Stroke?.Hex,
        _ => sym.Fill?.Hex ?? sym.Stroke?.Hex,
    };

    private static void ReadUniqueValues(JsonElement rend, Ctx ctx)
    {
        var fields = rend.TryGetProperty("fields", out var f) && f.ValueKind == JsonValueKind.Array
            ? f.EnumerateArray().Select(x => x.AsText() ?? "").ToArray() : Array.Empty<string>();
        var classes = new List<(string Value, string Label, Sym Sym)>();
        if (rend.TryGetProperty("groups", out var groups) && groups.ValueKind == JsonValueKind.Array)
        {
            foreach (var group in groups.EnumerateArray())
            {
                if (!group.TryGetProperty("classes", out var cls) || cls.ValueKind != JsonValueKind.Array) continue;
                foreach (var c in cls.EnumerateArray())
                {
                    var label0 = c.TryGetProperty("label", out var lb0) ? lb0.AsText() ?? "" : "";
                    if (c.TryGetProperty("visible", out var vis) && vis.ValueKind == JsonValueKind.False)
                    {
                        ctx.Add("Symbols", Fit.Approximated, "A class that is switched off in Pro hides its features there. On the portal they are drawn in the layer's base look.");
                        continue;
                    }
                    var sym = c.TryGetProperty("symbol", out var sy) ? ReadSymbol(sy) : null;
                    if (sym is null)
                    {
                        ctx.Add("Symbols", Fit.Approximated, $"The symbol of the class \"{Short(label0)}\" could not be read. Its features are drawn in the layer's base look.");
                        continue;
                    }
                    var values = c.TryGetProperty("values", out var vs) && vs.ValueKind == JsonValueKind.Array ? vs.EnumerateArray().ToArray() : Array.Empty<JsonElement>();
                    var label = label0;
                    foreach (var v in values)
                    {
                        var fv = v.TryGetProperty("fieldValues", out var fvs) && fvs.ValueKind == JsonValueKind.Array ? fvs.EnumerateArray().Select(x => x.AsText() ?? "").ToArray() : Array.Empty<string>();
                        if (fv.Length == 0) continue;
                        if (fv[0] == "<Null>")
                        {
                            ctx.Add("Symbols", Fit.NotCarried, "A <Null> class cannot match on the portal. Features with no value are drawn in the layer's base look.");
                            continue;
                        }
                        classes.Add((fv[0], label, sym));
                    }
                }
            }
        }
        Sym? def = null;
        var useDefault = rend.TryGetProperty("useDefaultSymbol", out var ud) && ud.ValueKind == JsonValueKind.True;
        if (rend.TryGetProperty("defaultSymbol", out var ds)) def = ReadSymbol(ds);

        if (fields.Length != 1 || classes.Count == 0)
        {
            ctx.Add("Symbols", Fit.NotCarried,
                fields.Length > 1
                    ? $"Unique values on {fields.Length} fields ({string.Join(", ", fields)}) are not available. The layer is drawn with one symbol."
                    : "The unique value classes could not be read. The layer is drawn with one symbol.");
            var one = def ?? classes.FirstOrDefault().Sym;
            if (one is not null) ApplySymbol(one, ctx, "Default symbol");
            return;
        }

        // The layer-level look (outline, size, dash) comes from the first class, the colors from each class.
        var baseSym = def ?? classes[0].Sym;
        ApplySymbol(baseSym, ctx, "Symbols");
        var cats = new List<object?>();
        var seen = new HashSet<string>();
        foreach (var (value, _, sym) in classes)
        {
            if (!seen.Add(value)) continue;
            var color = ClassColor(sym);
            if (color is null)
            {
                ctx.Add("Symbols", Fit.Approximated, $"A class (value {Short(value)}) has no color to carry. Its features are drawn in the layer's base look.");
                continue;
            }
            cats.Add(new Dictionary<string, object?> { ["value"] = value, ["color"] = color });
            if (sym.Kind == "point" && baseSym.RadiusPx is { } br && sym.RadiusPx is { } r && Math.Abs(br - r) > 0.01)
                ctx.Add("Symbols", Fit.Approximated, "Classes with different marker sizes are all drawn at one size.");
            if (sym.Picture || sym.MarkerNotCircle || sym.NonSolidFill)
                ctx.Add("Symbols", Fit.Approximated, "Class symbols that are pictures, other marker shapes or hatches are drawn as plain colors.");
            if (sym.Kind == "line" && ((sym.StrokeWidthPx ?? 0) != (baseSym.StrokeWidthPx ?? 0) || (sym.Dash ?? "solid") != (baseSym.Dash ?? "solid")))
                ctx.Add("Symbols", Fit.Approximated, "Line classes that differ in width or dash are drawn with one width and dash. Only the colors differ.");
        }
        if (!useDefault && def is null)
            ctx.Add("Symbols", Fit.Approximated, "Features whose value is in no class are hidden in Pro. On the portal they are drawn in the layer's base look.");
        ctx.R.Renderer = new Dictionary<string, object?> { ["kind"] = "unique-values", ["field"] = fields[0], ["categories"] = cats };
        ctx.Add("Symbols", Fit.Carried, $"Unique values on {fields[0]}: {cats.Count} classes.");
    }

    private static void ReadClassBreaks(JsonElement rend, Ctx ctx)
    {
        var field = rend.TryGetProperty("field", out var f) ? f.AsText() ?? "" : "";
        var breaks = new List<(double Upper, Sym Sym)>();
        if (rend.TryGetProperty("breaks", out var bs) && bs.ValueKind == JsonValueKind.Array)
        {
            foreach (var b in bs.EnumerateArray())
            {
                if (!b.TryGetProperty("upperBound", out var ub) || ub.ValueKind != JsonValueKind.Number) continue;
                var sym = b.TryGetProperty("symbol", out var sy) ? ReadSymbol(sy) : null;
                if (sym is null) continue;
                breaks.Add((ub.GetDouble(), sym));
            }
        }
        if (field == "" || breaks.Count == 0)
        {
            ctx.Add("Symbols", Fit.NotCarried, "The graduated classes could not be read. The layer is drawn with one symbol.");
            return;
        }
        var colors = breaks.Select(b => ClassColor(b.Sym)).ToList();
        if (colors.Any(c => c is null))
        {
            ctx.Add("Symbols", Fit.NotCarried, "A graduated class has no color to carry. The layer is drawn with one symbol.");
            return;
        }
        ApplySymbol(breaks[0].Sym, ctx, "Symbols");
        var sizes = breaks.Select(b => b.Sym.RadiusPx ?? 0).Distinct().Count();
        var widths = breaks.Select(b => b.Sym.StrokeWidthPx ?? 0).Distinct().Count();
        if (sizes > 1 || (breaks[0].Sym.Kind == "line" && widths > 1))
            ctx.Add("Symbols", Fit.Approximated, "Graduated sizes or widths are not available. The classes are drawn in their colors at one size.");
        ctx.R.Renderer = new Dictionary<string, object?>
        {
            ["kind"] = "class-breaks",
            ["field"] = field,
            ["stops"] = breaks.Take(breaks.Count - 1).Select(b => (object)b.Upper).ToList(),
            ["colors"] = colors.Select(c => (object)c!).ToList(),
        };
        ctx.Add("Symbols", Fit.Carried, $"Graduated colors on {field}: {breaks.Count} classes.");
        ctx.Add("Symbols", Fit.Approximated, "A value equal to a class's upper limit falls in that class in Pro and in the next class on the portal.");
        // Pro writes the smallest number a double can hold when there is no lower limit. That is no limit at all, so it is not said.
        if (rend.TryGetProperty("minimumBreak", out var mb) && mb.ValueKind == JsonValueKind.Number && mb.TryGetDouble(out var lowest) && double.IsFinite(lowest) && lowest > -1e300)
            ctx.Add("Symbols", Fit.Approximated, $"Features with a value below Pro's lowest break ({Num(lowest)}) are hidden in Pro. On the portal they are drawn in the first class.");
    }

    // ==========================================================
    // Labels

    private static void ReadLabels(JsonElement layer, Ctx ctx, double lat)
    {
        var visible = layer.TryGetProperty("labelVisibility", out var lv) && lv.ValueKind == JsonValueKind.True;
        if (!layer.TryGetProperty("labelClasses", out var classes) || classes.ValueKind != JsonValueKind.Array || classes.GetArrayLength() == 0)
        {
            if (visible) ctx.Add("Labels", Fit.NotCarried, "Labels are on but no label class could be read.");
            return;
        }
        var all = classes.EnumerateArray().ToArray();
        if (!visible)
        {
            ctx.Add("Labels", Fit.Carried, "Labels are off in Pro, so they are off on the portal.");
            return;
        }
        var cls = all[0];
        if (all.Length > 1)
            ctx.Add("Labels", Fit.Approximated, $"The layer has {all.Length} label classes. Only the first ({(cls.TryGetProperty("name", out var nm) ? nm.AsText() : "unnamed")}) is carried.");
        if (cls.TryGetProperty("whereClause", out var wc) && wc.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(wc.AsText()))
            ctx.Add("Labels", Fit.NotCarried, $"The label class has its own filter ({wc.AsText()}). All features are labeled.");

        var expr = cls.TryGetProperty("expression", out var ex) ? ex.AsText() ?? "" : "";
        var engine = cls.TryGetProperty("expressionEngine", out var ee) ? ee.AsText() ?? "" : "";
        var template = ExpressionToTemplate(expr, engine, out var exact);
        var labels = ctx.R.Labels;
        if (template is null)
        {
            ctx.Add("Labels", Fit.NotCarried, $"The label expression ({Short(expr)}) is too complex to carry. Labels are off. Rebuild it as a computed field or a template.");
            return;
        }
        labels["enabled"] = true;
        labels["template"] = template;
        ctx.Add("Labels", exact ? Fit.Carried : Fit.Approximated, exact ? $"Labels show {template}." : $"The label expression ({Short(expr)}) became the template {template}. Check the result.");

        if (cls.TryGetProperty("textSymbol", out var ts))
        {
            var sym = ts.TryGetProperty("symbol", out var tsy) ? tsy : ts;
            var text = sym.ValueKind == JsonValueKind.Object && sym.TryGetProperty("symbol", out var tin) && tin.ValueKind == JsonValueKind.Object && !sym.TryGetProperty("height", out _) ? tin : sym;
            if (text.ValueKind == JsonValueKind.Object)
            {
                if (text.TryGetProperty("height", out var h) && h.ValueKind == JsonValueKind.Number) labels["size"] = Math.Round(h.GetDouble() * PxPerPoint, 1);
                var inner = text.TryGetProperty("symbol", out var isy) ? ReadSymbol(isy) : null;
                if (inner?.Fill is { } fc) labels["color"] = fc.Hex;
                var haloSym = text.TryGetProperty("haloSymbol", out var hsy) ? ReadSymbol(hsy) : null;
                if (haloSym is not null && text.TryGetProperty("haloSize", out var hs) && hs.ValueKind == JsonValueKind.Number)
                {
                    labels["haloWidth"] = Math.Round(hs.GetDouble() * PxPerPoint, 2);
                    if (haloSym.Fill is { } hc) labels["haloColor"] = hc.Hex;
                }
                else labels["haloWidth"] = 0.0; // no halo symbol: Pro draws none
            }
        }
        // Pro writes a line position into every label class, whatever the layer holds. Only a line layer's labels follow the line: the
        // label class says which kind of feature it is for (Point, Line or Polygon). A class that does not say keeps the older reading.
        var forFeature = cls.TryGetProperty("maplexLabelPlacementProperties", out var mf) && mf.ValueKind == JsonValueKind.Object
            && mf.TryGetProperty("featureType", out var ft2) && ft2.ValueKind == JsonValueKind.String ? ft2.GetString() : null;
        if (cls.TryGetProperty("standardLabelPlacementProperties", out var sp) && sp.ValueKind == JsonValueKind.Object
            && sp.TryGetProperty("lineLabelPosition", out _) && (forFeature is null || string.Equals(forFeature, "Line", StringComparison.OrdinalIgnoreCase)))
            labels["placement"] = "line";
        else if (cls.TryGetProperty("maplexLabelPlacementProperties", out var mp) && mp.ValueKind == JsonValueKind.Object)
            ctx.Add("Labels", Fit.Approximated, "Maplex placement rules are not carried. Labels use the portal's automatic placement.");
        if (cls.TryGetProperty("minimumScale", out var mins) && mins.ValueKind == JsonValueKind.Number && mins.GetDouble() > 0)
            ctx.R.LabelsMinZoom = Math.Round(ZoomForScale(mins.GetDouble(), lat), 1);
        if (cls.TryGetProperty("maximumScale", out var maxs) && maxs.ValueKind == JsonValueKind.Number && maxs.GetDouble() > 0)
            ctx.R.LabelsMaxZoom = Math.Round(ZoomForScale(maxs.GetDouble(), lat), 1);
        if (ctx.R.LabelsMinZoom is not null || ctx.R.LabelsMaxZoom is not null)
            ctx.Add("Labels", Fit.Approximated, "Label scale limits are converted to zoom levels at the layer's latitude.");
    }

    private static string Short(string s) => s.Length <= 60 ? s.Replace('\n', ' ') : s[..57].Replace('\n', ' ') + "...";

    private static readonly Regex ArcadeField = new(@"^\$feature(?:\.(?<n>[A-Za-z_][A-Za-z0-9_]*)|\[""(?<q>[^""]+)""\]|\['(?<s>[^']+)'\])$", RegexOptions.Compiled);
    private static readonly Regex BracketField = new(@"^\[(?<n>[^\]]+)\]$", RegexOptions.Compiled);
    private static readonly Regex PythonField = new(@"^!(?<n>[^!]+)!$", RegexOptions.Compiled);

    /// <summary>
    /// A label expression as a portal template, for the common simple cases: one field, or fields and text joined
    /// with + or &amp;. Returns null for anything else (functions, conditions, formatting).
    /// </summary>
    public static string? ExpressionToTemplate(string expression, string engine, out bool exact)
    {
        exact = false;
        var text = expression.Trim();
        if (text == "") return null;
        var parts = SplitTop(text);
        if (parts is null || parts.Count == 0) return null;
        var sb = new StringBuilder();
        foreach (var p in parts)
        {
            var part = p.Trim();
            if (part.Length >= 2 && (part[0] == '"' && part[^1] == '"' || part[0] == '\'' && part[^1] == '\''))
            {
                var lit = part[1..^1];
                if (lit.Contains("{{")) return null;
                sb.Append(lit);
                continue;
            }
            var field = FieldName(part);
            if (field is null) return null;
            sb.Append("{{").Append(field).Append("}}");
        }
        exact = parts.Count == 1;
        return sb.ToString();
    }

    private static string? FieldName(string part)
    {
        var m = ArcadeField.Match(part);
        if (m.Success) return m.Groups["n"].Success ? m.Groups["n"].Value : m.Groups["q"].Success ? m.Groups["q"].Value : m.Groups["s"].Value;
        m = BracketField.Match(part);
        if (m.Success) return m.Groups["n"].Value;
        m = PythonField.Match(part);
        return m.Success ? m.Groups["n"].Value : null;
    }

    /// <summary>Split on top level + or &amp; outside quotes. Null when a quote is not closed.</summary>
    private static List<string>? SplitTop(string text)
    {
        var parts = new List<string>();
        var cur = new StringBuilder();
        char quote = '\0';
        foreach (var ch in text)
        {
            if (quote != '\0')
            {
                cur.Append(ch);
                if (ch == quote) quote = '\0';
                continue;
            }
            if (ch == '"' || ch == '\'') { quote = ch; cur.Append(ch); continue; }
            if (ch == '+' || ch == '&') { parts.Add(cur.ToString()); cur.Clear(); continue; }
            cur.Append(ch);
        }
        if (quote != '\0') return null;
        parts.Add(cur.ToString());
        return parts.All(p => p.Trim().Length > 0) ? parts : null;
    }

    // ==========================================================
    // Pop-up

    private static readonly Regex Token = new(@"\{(?<n>[A-Za-z_][A-Za-z0-9_\.]*)\}", RegexOptions.Compiled);
    private static readonly Regex ExpressionToken = new(@"\{expression/[^}]*\}", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex ScriptTag = new(@"<\s*(script|iframe|object|embed)\b[\s\S]*?(<\s*/\s*\1\s*>|$)", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex EventAttribute = new(@"\s+on[a-z]+\s*=\s*(""[^""]*""|'[^']*'|[^\s>]+)", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex JsUrl = new(@"javascript\s*:", RegexOptions.Compiled | RegexOptions.IgnoreCase);

    private static void ReadPopup(JsonElement layer, Ctx ctx)
    {
        var popup = ctx.R.Popup;
        // Only the person turning pop-ups off in Pro turns them off here. A layer with no custom pop-up still shows
        // Pro's default one, which lists every field, and that is what the portal's "all fields" mode does.
        var off = (layer.TryGetProperty("showPopups", out var sp) && sp.ValueKind == JsonValueKind.False)
               || (layer.TryGetProperty("popupsDisabled", out var pd) && pd.ValueKind == JsonValueKind.True);
        if (off)
        {
            popup["enabled"] = false;
            ctx.Add("Pop-up", Fit.Carried, "Pop-ups are turned off in Pro, so they are off on the portal.");
            return;
        }
        if (!layer.TryGetProperty("popupInfo", out var info) || info.ValueKind != JsonValueKind.Object)
        {
            popup["enabled"] = true;
            popup["mode"] = "all";
            ctx.Add("Pop-up", Fit.Carried, "The layer uses Pro's default pop-up, which lists every field. The portal pop-up lists every field too.");
            return;
        }
        ctx.R.PopupConfigured = true;
        var expressions = false;
        if (info.TryGetProperty("title", out var title) && title.ValueKind == JsonValueKind.String)
        {
            var t = title.AsText() ?? "";
            if (ExpressionToken.IsMatch(t)) { expressions = true; t = ExpressionToken.Replace(t, ""); }
            popup["titleTemplate"] = ToTemplate(ReduceHtml(t, ctx, out var titleChanged));
            if (!titleChanged) ctx.Add("Pop-up", Fit.Carried, $"Pop-up title: {Short(t)}.");
        }
        var media = info.TryGetProperty("mediaInfos", out var mi) && mi.ValueKind == JsonValueKind.Array ? mi.EnumerateArray().ToArray() : Array.Empty<JsonElement>();
        string? body = null;
        var bodyChanged = false;
        List<string>? pickedFields = null;
        foreach (var m in media)
        {
            var mt = m.TryGetProperty("type", out var mtt) ? mtt.AsText() : null;
            switch (mt)
            {
                case "CIMTextMediaInfo":
                    if (body is null && m.TryGetProperty("text", out var tx) && tx.ValueKind == JsonValueKind.String)
                    {
                        var txt = tx.AsText() ?? "";
                        if (ExpressionToken.IsMatch(txt)) { expressions = true; txt = ExpressionToken.Replace(txt, ""); }
                        body = ToTemplate(ReduceHtml(txt, ctx, out bodyChanged));
                    }
                    else ctx.Add("Pop-up", Fit.NotCarried, "A second text block in the pop-up is left out.");
                    break;
                case "CIMTableMediaInfo":
                    if (pickedFields is null)
                    {
                        pickedFields = m.TryGetProperty("fields", out var ff) && ff.ValueKind == JsonValueKind.Array
                            ? ff.EnumerateArray().Select(x => x.ValueKind == JsonValueKind.String ? x.AsText() ?? "" : x.TryGetProperty("name", out var nn) ? nn.AsText() ?? "" : "").Where(x => x != "").ToList()
                            : new List<string>();
                    }
                    break;
                case "CIMAttachmentsMediaInfo":
                    ctx.Add("Pop-up", Fit.Approximated, "The pop-up's attachment list is not a separate part on the portal. Attachments show with the feature as in any portal layer.");
                    break;
                case "CIMChartMediaInfo":
                    ctx.Add("Pop-up", Fit.NotCarried, "A chart in the pop-up is left out. Charts are not carried yet.");
                    break;
                case "CIMImageMediaInfo":
                    ctx.Add("Pop-up", Fit.NotCarried, "An image in the pop-up is left out.");
                    break;
                default:
                    ctx.Add("Pop-up", Fit.NotCarried, $"A pop-up part of type {mt ?? "(unnamed)"} is left out.");
                    break;
            }
        }
        if (body is not null)
        {
            popup["mode"] = "template";
            popup["bodyTemplate"] = body;
            if (!bodyChanged) ctx.Add("Pop-up", Fit.Carried, "The pop-up text, with its fields, came across as a template.");
            if (pickedFields is not null) ctx.Add("Pop-up", Fit.Approximated, "The pop-up has both text and a field table. Only the text is carried.");
        }
        else if (pickedFields is not null && pickedFields.Count > 0)
        {
            popup["mode"] = "picked";
            popup["fields"] = pickedFields;
            ctx.Add("Pop-up", Fit.Carried, $"The pop-up shows {pickedFields.Count} fields, in Pro's order.");
        }
        else
        {
            popup["mode"] = "all";
            ctx.Add("Pop-up", Fit.Approximated, "The pop-up lists no fields, so the portal shows every field.");
        }
        if (expressions)
            ctx.Add("Pop-up", Fit.NotCarried, "The pop-up uses Arcade expressions. They are left out. Rebuild each as a computed field or a layer rule.");
        if (info.TryGetProperty("fieldDescriptions", out _) || layer.TryGetProperty("featureTable", out var ft) && ft.ValueKind == JsonValueKind.Object && ft.TryGetProperty("fieldDescriptions", out var fd) && fd.ValueKind == JsonValueKind.Array && fd.EnumerateArray().Any(x => x.TryGetProperty("numberFormat", out _)))
            ctx.Add("Pop-up", Fit.Approximated, "Number and date formats on pop-up fields are not carried yet. Values show in the portal's standard format.");
    }

    private static readonly Regex LinkWithField = new(@"<a\b[^>]*\bhref\s*=\s*(?:""(?!https?://|\{)(?<addr>[^""]*\{[A-Za-z_][^""]*)""|'(?!https?://|\{)(?<addr>[^']*\{[A-Za-z_][^']*)')[^>]*>(?<inner>[\s\S]*?)</a\s*>", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex ImgWithField = new(@"<img\b[^>]*\bsrc\s*=\s*(?:""(?<addr>[^""]*\{[A-Za-z_][^""]*)""|'(?<addr>[^']*\{[A-Za-z_][^']*)')[^>]*>", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex FieldHref = new(@"<a\b[^>]*\bhref\s*=\s*[""']?(?:https?://[^""'>\s]*)?\{[A-Za-z_]", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex TableBlock = new(@"<table\b[^>]*>(?<t>[\s\S]*?)</table\s*>", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex TableRow = new(@"<tr\b[^>]*>(?<r>[\s\S]*?)</tr\s*>", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex TableCell = new(@"<t[dh]\b[^>]*>(?<c>[\s\S]*?)</t[dh]\s*>", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex AnyTag = new(@"<(?<close>/?)(?<name>[A-Za-z][A-Za-z0-9]*)(?<attrs>[^>]*)>", RegexOptions.Compiled);
    private static readonly Regex HrefAttr = new(@"\bhref\s*=\s*(?:""(?<u>(?:https?://|\{)[^""]*)""|'(?<u>(?:https?://|\{)[^']*)')", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    // The tags the portal's pop-up sanitizer keeps (sanitizePopupHtml). Every other element is shown as escaped text there.
    private static readonly HashSet<string> AllowedTags = new(StringComparer.OrdinalIgnoreCase)
    { "a", "b", "strong", "em", "i", "span", "br", "p", "div", "ul", "ol", "li", "h1", "h2", "h3" };

    /// <summary>
    /// Reduces Pro's pop-up HTML to what the portal shows: a table becomes one "label: value" line per row, scripts, frames,
    /// images, fonts, styles and every attribute but a web link's address are removed, other tags lose their tags and keep their text.
    /// Anything it changed is said in the report, so a result is only "carried" when it came across unchanged.
    /// </summary>
    private static string ReduceHtml(string html, Ctx ctx, out bool changed)
    {
        var changes = new List<string>();
        var text = html;

        var dangerous = EventAttribute.IsMatch(text) || ScriptTag.IsMatch(text) || JsUrl.IsMatch(text);
        text = ScriptTag.Replace(text, "");
        text = EventAttribute.Replace(text, "");
        if (dangerous) ctx.Add("Pop-up", Fit.NotCarried, "Scripts, frames and event handlers in the pop-up text are removed.");

        // A field used only inside a link or image address would vanish with the tag. Keep its value as visible text.
        var addressFields = new SortedSet<string>(StringComparer.Ordinal);
        text = LinkWithField.Replace(text, m =>
        {
            foreach (Match t in Token.Matches(m.Groups["addr"].Value)) addressFields.Add(t.Groups["n"].Value);
            var inner = m.Groups["inner"].Success ? m.Groups["inner"].Value : "";
            return inner + " (" + string.Join(" ", Token.Matches(m.Groups["addr"].Value).Select(t => "{" + t.Groups["n"].Value + "}")) + ")";
        });
        text = ImgWithField.Replace(text, m =>
        {
            foreach (Match t in Token.Matches(m.Groups["addr"].Value)) addressFields.Add(t.Groups["n"].Value);
            return "(" + string.Join(" ", Token.Matches(m.Groups["addr"].Value).Select(t => "{" + t.Groups["n"].Value + "}")) + ")";
        });
        if (addressFields.Count > 0)
            changes.Add($"{string.Join(", ", addressFields.Select(f => "{" + f + "}"))} {(addressFields.Count == 1 ? "was" : "were")} used in an image address or a link that is not a web address, so the value is shown as text and is not a working link");
        if (FieldHref.IsMatch(text))
            ctx.Add("Pop-up", Fit.Approximated, "A link's address comes from a field. It works on the portal when the value is a web address (http or https) and is dropped otherwise.");

        if (Regex.Matches(text, @"<table\b", RegexOptions.IgnoreCase).Count > 1)
        {
            // Tables inside tables cannot be turned into lines without mixing up labels and values: list the fields instead.
            var names = new List<string>();
            foreach (Match t in Token.Matches(text)) if (!names.Contains(t.Groups["n"].Value)) names.Add(t.Groups["n"].Value);
            changed = true;
            ctx.Add("Pop-up", Fit.Approximated, names.Count > 0
                ? $"The pop-up has a table inside a table, which the portal cannot show. It lists its {names.Count} fields instead, one per line."
                : "The pop-up has a table inside a table, which the portal cannot show. Its text is left out.");
            return string.Join("<br>", names.Select(n => n + ": {" + n + "}"));
        }

        if (TableBlock.IsMatch(text))
        {
            text = TableBlock.Replace(text, m =>
            {
                var lines = new List<string>();
                foreach (Match row in TableRow.Matches(m.Groups["t"].Value))
                {
                    var cells = TableCell.Matches(row.Groups["r"].Value).Select(c => Regex.Replace(c.Groups["c"].Value, @"<[^>]+>", "").Trim()).Where(c => c.Length > 0).ToList();
                    if (cells.Count > 0) lines.Add(string.Join(": ", cells));
                }
                // A table is a block: its lines start on a new line, so text just before it does not run into the first row.
                return lines.Count > 0 ? "<br>" + string.Join("<br>", lines) + "<br>" : "";
            });
            text = Regex.Replace(text, @"^(\s*<br>)+", "", RegexOptions.IgnoreCase);
            changes.Add("tables became one line per row");
        }

        var removed = new SortedSet<string>(StringComparer.OrdinalIgnoreCase);
        var hadStyle = false;
        text = AnyTag.Replace(text, m =>
        {
            var name = m.Groups["name"].Value.ToLowerInvariant();
            var closing = m.Groups["close"].Value == "/";
            if (!AllowedTags.Contains(name))
            {
                removed.Add(name);
                return "";
            }
            if (closing) return $"</{name}>";
            if (name == "br") return "<br>";
            var attrs = m.Groups["attrs"].Value;
            if (Regex.IsMatch(attrs, @"\bstyle\s*=", RegexOptions.IgnoreCase)) hadStyle = true;
            if (name == "a" && HrefAttr.Match(attrs) is { Success: true } h) return $"<a href=\"{h.Groups["u"].Value}\">";
            return $"<{name}>";
        });
        if (JsUrl.IsMatch(text)) text = JsUrl.Replace(text, "");
        if (removed.Count > 0) changes.Add($"{string.Join(", ", removed.Select(r => "<" + r + ">"))} {(removed.Count == 1 ? "was" : "were")} removed (images are dropped, other tags keep their text)");
        if (hadStyle) changes.Add("styles were removed");

        // Plain text with line breaks collapses to one line in a page, so a bare newline becomes a break. Text that has tags already
        // has its own layout, and the newlines between tags are only spacing.
        text = AnyTag.IsMatch(text) ? Regex.Replace(text, @"\s*\r?\n\s*", " ") : Regex.Replace(text.Trim(), @"\r?\n", "<br>");
        changed = dangerous || changes.Count > 0;
        if (changes.Count > 0)
            ctx.Add("Pop-up", Fit.Approximated, $"The pop-up formatting was reduced to what the portal shows: {string.Join("; ", changes)}.");
        return text;
    }

    private static string ToTemplate(string text) => Token.Replace(text, m => "{{" + m.Groups["n"].Value + "}}");

    // ==========================================================
    // Scale range, definition query

    private static void ReadScale(JsonElement layer, Ctx ctx, double lat)
    {
        var min = layer.TryGetProperty("minScale", out var a) && a.ValueKind == JsonValueKind.Number ? a.GetDouble() : 0;
        var max = layer.TryGetProperty("maxScale", out var b) && b.ValueKind == JsonValueKind.Number ? b.GetDouble() : 0;
        if (min > 0) ctx.R.MinZoom = Math.Round(ZoomForScale(min, lat), 1);
        if (max > 0) ctx.R.MaxZoom = Math.Round(ZoomForScale(max, lat), 1);
        if (min > 0 || max > 0) ctx.Add("Scale range", Fit.Approximated, "The layer's visibility range is converted from map scale to zoom level at the layer's latitude.");
    }

    private static void ReadFilterNote(JsonElement layer, Ctx ctx)
    {
        if (layer.TryGetProperty("featureTable", out var ft) && ft.ValueKind == JsonValueKind.Object
            && ft.TryGetProperty("definitionExpression", out var de) && de.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(de.AsText()))
            // Uploaded with the filter applied: the portal layer holds what Pro showed, so the look is close, not lost.
            ctx.Add("Filter", ctx.Uploaded == true ? Fit.Approximated : Fit.NotCarried, ctx.Uploaded switch
            {
                true => $"The layer's filter ({Short(de.AsText()!)}) is not put on the portal map. Only the features that match it were uploaded, so the portal layer holds just those.",
                false => $"The layer's filter ({Short(de.AsText()!)}) is not put on the portal map. The layer was already on the portal, which holds every feature, and the map shows all of them.",
                null => $"The layer's filter ({Short(de.AsText()!)}) is not put on the portal map.",
            });
    }

    /// <summary>The portal's own zoom for a map scale at a latitude: MapLibre's 512 pixel tiles at 96 dpi.</summary>
    public static double ZoomForScale(double scale, double latitudeDeg) => GratisGIS.Client.Publish.MapBuilder.ZoomForScale(scale, latitudeDeg);

    /// <summary>The report as plain lines for a result screen: "Carried: ...", "Approximated: ...", "Not carried: ...".</summary>
    public static IEnumerable<string> Lines(StyleTranslation t) =>
        t.Report.Select(r => $"{r.Area}: {(r.Fit == Fit.NotCarried ? "not carried" : r.Fit.ToString().ToLowerInvariant())}. {r.Detail}");

    /// <summary>The numbers the invariant culture would print, used where a test wants a stable string.</summary>
    internal static string Num(double d) => d.ToString("0.###", CultureInfo.InvariantCulture);
}
