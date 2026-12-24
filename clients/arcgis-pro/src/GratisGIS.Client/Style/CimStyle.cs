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
    /// <summary>False when the Pro layer has no pop-up at all. The caller should ask whether to turn click pop-ups on.</summary>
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
    public static StyleTranslation Translate(string layerCimJson, double latitudeDeg = 40)
    {
        var result = new StyleTranslation();
        using var doc = JsonDocument.Parse(layerCimJson);
        var root = doc.RootElement;
        var ctx = new Ctx(result);

        ReadRenderer(root, ctx);
        ReadLabels(root, ctx, latitudeDeg);
        ReadPopup(root, ctx);
        ReadScale(root, ctx, latitudeDeg);
        ReadFilterNote(root, ctx);
        return result;
    }

    // ---------------------------------------------------------------------------------------------------------
    // Colors

    /// <summary>A CIM color as <c>#rrggbb</c> and an opacity from 0 to 1, or null for a color it cannot read.</summary>
    public static (string Hex, double Opacity)? ReadColor(JsonElement color)
    {
        if (color.ValueKind != JsonValueKind.Object || !color.TryGetProperty("values", out var v) || v.ValueKind != JsonValueKind.Array) return null;
        var n = v.EnumerateArray().Select(e => e.ValueKind == JsonValueKind.Number ? e.GetDouble() : 0).ToArray();
        var type = color.TryGetProperty("type", out var t) ? t.GetString() : null;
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

    // ---------------------------------------------------------------------------------------------------------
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
        public bool StrokeTransparent;
        public List<string> Notes = new();
    }

    private static Sym? ReadSymbol(JsonElement symbolOrRef)
    {
        var s = symbolOrRef;
        if (s.ValueKind != JsonValueKind.Object) return null;
        if (s.TryGetProperty("symbol", out var inner) && inner.ValueKind == JsonValueKind.Object && (!s.TryGetProperty("symbolLayers", out _))) s = inner;
        var type = s.TryGetProperty("type", out var t) ? t.GetString() : null;
        var sym = new Sym { Kind = type switch { "CIMPointSymbol" => "point", "CIMLineSymbol" => "line", "CIMPolygonSymbol" => "polygon", _ => "" } };
        if (sym.Kind == "" || !s.TryGetProperty("symbolLayers", out var layers) || layers.ValueKind != JsonValueKind.Array) return null;
        foreach (var layer in layers.EnumerateArray())
        {
            if (layer.TryGetProperty("enable", out var en) && en.ValueKind == JsonValueKind.False) continue;
            var lt = layer.TryGetProperty("type", out var ltt) ? ltt.GetString() : null;
            switch (lt)
            {
                case "CIMSolidFill":
                    sym.FillLayers++;
                    if (sym.Fill is null && layer.TryGetProperty("color", out var fc)) sym.Fill = ReadColor(fc);
                    break;
                case "CIMSolidStroke":
                    sym.StrokeLayers++;
                    if (sym.Stroke is null)
                    {
                        if (layer.TryGetProperty("color", out var sc)) sym.Stroke = ReadColor(sc);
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
            if (!e.TryGetProperty("type", out var t) || t.GetString() != "CIMGeometricEffectDashes") continue;
            if (!e.TryGetProperty("dashTemplate", out var tpl) || tpl.ValueKind != JsonValueKind.Array) return "dash";
            var d = tpl.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.Number).Select(x => x.GetDouble()).ToArray();
            if (d.Length == 0) return "dash";
            var width = strokeLayer.TryGetProperty("width", out var w) && w.ValueKind == JsonValueKind.Number ? Math.Max(w.GetDouble(), 0.1) : 1;
            if (d.Length >= 4) return d.Length >= 6 ? "dash-dot-dot" : "dash-dot";
            var dash = d[0] * width;
            if (dash <= width * 1.2) return "dot";
            return dash < 4 * width ? "short-dash" : dash > 8 * width ? "long-dash" : "dash";
        }
        return null;
    }

    // ---------------------------------------------------------------------------------------------------------
    // Renderers

    private sealed class Ctx
    {
        public readonly StyleTranslation R;
        private readonly HashSet<string> _seen = new();
        public Ctx(StyleTranslation r) => R = r;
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
        var type = rend.TryGetProperty("type", out var t) ? t.GetString() : null;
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
        if (sym.NonSolidFill)
            ctx.Add(area, Fit.Approximated, "A hatch, gradient or picture fill is drawn as a plain fill in its main color.");
        if (sym.FillLayers > 1 || sym.StrokeLayers > 1)
            ctx.Add(area, Fit.Approximated, "A symbol with several fill or outline layers is drawn with the top fill and the top outline only.");
        foreach (var n in sym.Notes) ctx.Add(area, Fit.NotCarried, $"A symbol layer of type {n} is left out.");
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
            ? f.EnumerateArray().Select(x => x.GetString() ?? "").ToArray() : Array.Empty<string>();
        var classes = new List<(string Value, string Label, Sym Sym)>();
        if (rend.TryGetProperty("groups", out var groups) && groups.ValueKind == JsonValueKind.Array)
        {
            foreach (var group in groups.EnumerateArray())
            {
                if (!group.TryGetProperty("classes", out var cls) || cls.ValueKind != JsonValueKind.Array) continue;
                foreach (var c in cls.EnumerateArray())
                {
                    if (c.TryGetProperty("visible", out var vis) && vis.ValueKind == JsonValueKind.False) continue;
                    var sym = c.TryGetProperty("symbol", out var sy) ? ReadSymbol(sy) : null;
                    if (sym is null) continue;
                    var values = c.TryGetProperty("values", out var vs) && vs.ValueKind == JsonValueKind.Array ? vs.EnumerateArray().ToArray() : Array.Empty<JsonElement>();
                    var label = c.TryGetProperty("label", out var lb) ? lb.GetString() ?? "" : "";
                    foreach (var v in values)
                    {
                        var fv = v.TryGetProperty("fieldValues", out var fvs) && fvs.ValueKind == JsonValueKind.Array ? fvs.EnumerateArray().Select(x => x.GetString() ?? "").ToArray() : Array.Empty<string>();
                        if (fv.Length == 0) continue;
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
            if (color is null) continue;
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
        var field = rend.TryGetProperty("field", out var f) ? f.GetString() ?? "" : "";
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
    }

    // ---------------------------------------------------------------------------------------------------------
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
            ctx.Add("Labels", Fit.Approximated, $"The layer has {all.Length} label classes. Only the first ({(cls.TryGetProperty("name", out var nm) ? nm.GetString() : "unnamed")}) is carried.");
        if (cls.TryGetProperty("whereClause", out var wc) && wc.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(wc.GetString()))
            ctx.Add("Labels", Fit.NotCarried, $"The label class has its own filter ({wc.GetString()}). All features are labeled.");

        var expr = cls.TryGetProperty("expression", out var ex) ? ex.GetString() ?? "" : "";
        var engine = cls.TryGetProperty("expressionEngine", out var ee) ? ee.GetString() ?? "" : "";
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
                if (text.TryGetProperty("haloSize", out var hs) && hs.ValueKind == JsonValueKind.Number)
                {
                    labels["haloWidth"] = Math.Round(hs.GetDouble() * PxPerPoint, 2);
                    var haloSym = text.TryGetProperty("haloSymbol", out var hsy) ? ReadSymbol(hsy) : null;
                    if (haloSym?.Fill is { } hc) labels["haloColor"] = hc.Hex;
                }
                else labels["haloWidth"] = 0.0;
            }
        }
        if (cls.TryGetProperty("standardLabelPlacementProperties", out var sp) && sp.ValueKind == JsonValueKind.Object
            && sp.TryGetProperty("lineLabelPosition", out _))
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

    // ---------------------------------------------------------------------------------------------------------
    // Pop-up

    private static readonly Regex Token = new(@"\{(?<n>[A-Za-z_][A-Za-z0-9_\.]*)\}", RegexOptions.Compiled);
    private static readonly Regex ExpressionToken = new(@"\{expression/[^}]*\}", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex ScriptTag = new(@"<\s*(script|iframe|object|embed)\b[\s\S]*?(<\s*/\s*\1\s*>|$)", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex EventAttribute = new(@"\s+on[a-z]+\s*=\s*(""[^""]*""|'[^']*'|[^\s>]+)", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex JsUrl = new(@"javascript\s*:", RegexOptions.Compiled | RegexOptions.IgnoreCase);

    private static void ReadPopup(JsonElement layer, Ctx ctx)
    {
        var popup = ctx.R.Popup;
        if (!layer.TryGetProperty("popupInfo", out var info) || info.ValueKind != JsonValueKind.Object)
        {
            popup["enabled"] = false;
            ctx.Add("Pop-up", Fit.Carried, "The layer has no pop-up in Pro. Pop-ups are off. Turn them on if people should be able to click features.");
            return;
        }
        ctx.R.PopupConfigured = true;
        if (layer.TryGetProperty("popupsDisabled", out var pd) && pd.ValueKind == JsonValueKind.True)
        {
            popup["enabled"] = false;
            ctx.Add("Pop-up", Fit.Carried, "Pop-ups are turned off in Pro, so they are off on the portal.");
            return;
        }
        var expressions = false;
        if (info.TryGetProperty("title", out var title) && title.ValueKind == JsonValueKind.String)
        {
            var t = title.GetString() ?? "";
            if (ExpressionToken.IsMatch(t)) { expressions = true; t = ExpressionToken.Replace(t, ""); }
            popup["titleTemplate"] = ToTemplate(StripMarkup(t, ctx));
            ctx.Add("Pop-up", Fit.Carried, $"Pop-up title: {Short(t)}.");
        }
        var media = info.TryGetProperty("mediaInfos", out var mi) && mi.ValueKind == JsonValueKind.Array ? mi.EnumerateArray().ToArray() : Array.Empty<JsonElement>();
        string? body = null;
        List<string>? pickedFields = null;
        foreach (var m in media)
        {
            var mt = m.TryGetProperty("type", out var mtt) ? mtt.GetString() : null;
            switch (mt)
            {
                case "CIMTextMediaInfo":
                    if (body is null && m.TryGetProperty("text", out var tx) && tx.ValueKind == JsonValueKind.String)
                    {
                        var txt = tx.GetString() ?? "";
                        if (ExpressionToken.IsMatch(txt)) { expressions = true; txt = ExpressionToken.Replace(txt, ""); }
                        body = ToTemplate(StripMarkup(txt, ctx));
                    }
                    else ctx.Add("Pop-up", Fit.NotCarried, "A second text block in the pop-up is left out.");
                    break;
                case "CIMTableMediaInfo":
                    if (pickedFields is null)
                    {
                        pickedFields = m.TryGetProperty("fields", out var ff) && ff.ValueKind == JsonValueKind.Array
                            ? ff.EnumerateArray().Select(x => x.ValueKind == JsonValueKind.String ? x.GetString() ?? "" : x.TryGetProperty("name", out var nn) ? nn.GetString() ?? "" : "").Where(x => x != "").ToList()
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
            ctx.Add("Pop-up", Fit.Carried, "The pop-up text, with its fields, came across as a template.");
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

    private static string StripMarkup(string html, Ctx ctx)
    {
        var cleaned = ScriptTag.Replace(html, "");
        cleaned = EventAttribute.Replace(cleaned, "");
        cleaned = JsUrl.Replace(cleaned, "");
        if (cleaned != html) ctx.Add("Pop-up", Fit.NotCarried, "Scripts, frames and event handlers in the pop-up text are removed.");
        return cleaned;
    }

    private static string ToTemplate(string text) => Token.Replace(text, m => "{{" + m.Groups["n"].Value + "}}");

    // ---------------------------------------------------------------------------------------------------------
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
            && ft.TryGetProperty("definitionExpression", out var de) && de.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(de.GetString()))
            ctx.Add("Filter", Fit.NotCarried, $"The layer's definition query ({Short(de.GetString()!)}) is not translated here. The portal layer holds every feature.");
    }

    /// <summary>Web Mercator zoom for a map scale denominator at a latitude (96 dpi screen).</summary>
    public static double ZoomForScale(double scale, double latitudeDeg)
    {
        if (scale <= 0) return 2;
        const double z0 = 559082264.0287178;
        var lat = Math.Clamp(latitudeDeg, -85.051129, 85.051129);
        var z = Math.Log2(z0 * Math.Cos(lat * Math.PI / 180) / scale);
        return Math.Clamp(z, 0, 22);
    }

    /// <summary>The report as plain lines for a result screen: "Carried: ...", "Approximated: ...", "Not carried: ...".</summary>
    public static IEnumerable<string> Lines(StyleTranslation t) =>
        t.Report.Select(r => $"{r.Area}: {(r.Fit == Fit.NotCarried ? "not carried" : r.Fit.ToString().ToLowerInvariant())}. {r.Detail}");

    /// <summary>The numbers the invariant culture would print, used where a test wants a stable string.</summary>
    internal static string Num(double d) => d.ToString("0.###", CultureInfo.InvariantCulture);
}
