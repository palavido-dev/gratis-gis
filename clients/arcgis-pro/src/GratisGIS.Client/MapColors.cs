// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Globalization;
using System.Text.Json;

namespace GratisGIS.Client;

/// <summary>A color with alpha from 0 (clear) to 1 (solid).</summary>
public sealed record Rgba(int R, int G, int B, double A)
{
    /// <summary>Reads #rgb, #rrggbb, #rrggbbaa, rgb(r,g,b) and rgba(r,g,b,a). Anything else is not a color here.</summary>
    public static Rgba? Parse(string? text)
    {
        if (string.IsNullOrWhiteSpace(text)) return null;
        var t = text.Trim();
        if (t.StartsWith('#'))
        {
            var h = t.Substring(1);
            if (h.Length is 3 or 4) h = string.Concat(h.Select(c => new string(c, 2)));
            if (h.Length is not (6 or 8) || !h.All(Uri.IsHexDigit)) return null;
            int P(int i) => int.Parse(h.AsSpan(i, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture);
            return new Rgba(P(0), P(2), P(4), h.Length == 8 ? P(6) / 255.0 : 1);
        }
        var open = t.IndexOf('(');
        if (open > 0 && t.EndsWith(')') && (t.StartsWith("rgb(", StringComparison.OrdinalIgnoreCase) || t.StartsWith("rgba(", StringComparison.OrdinalIgnoreCase)))
        {
            var parts = t.Substring(open + 1, t.Length - open - 2).Split(',', StringSplitOptions.TrimEntries);
            if (parts.Length is not (3 or 4)) return null;
            var n = new double[parts.Length];
            for (var i = 0; i < parts.Length; i++) if (!double.TryParse(parts[i], NumberStyles.Float, CultureInfo.InvariantCulture, out n[i])) return null;
            if (n.Take(3).Any(v => v < 0 || v > 255)) return null;
            var a = parts.Length == 4 ? n[3] : 1;
            return a is < 0 or > 1 ? null : new Rgba((int)Math.Round(n[0]), (int)Math.Round(n[1]), (int)Math.Round(n[2]), a);
        }
        return null;
    }
}

public sealed record PointColors(Rgba Color, double Radius, Rgba Stroke, double StrokeWidth);
public sealed record LineColors(Rgba Color, double Width);
public sealed record PolygonColors(Rgba Fill, double FillOpacity, Rgba Stroke, double StrokeWidth);
public sealed record ColorCategory(string Value, Rgba Color);

/// <summary>How a portal layer is colored: one color, a color per value, or a color per number range.</summary>
public sealed record LayerColors(
    PointColors? Point, LineColors? Line, PolygonColors? Polygon,
    string Kind, string? Field, IReadOnlyList<ColorCategory> Categories, IReadOnlyList<double> Stops, IReadOnlyList<Rgba> Colors, string? Unsupported)
{
    /// <summary>Reads a portal map layer entry. Null when the entry has no style block this add-in can read, and then Pro's own default stays.</summary>
    public static LayerColors? Read(JsonElement entry)
    {
        if (!entry.TryGetProperty("style", out var st) || st.ValueKind != JsonValueKind.Object) return null;
        static double? D(JsonElement e, string n) => e.ValueKind == JsonValueKind.Object && e.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetDouble() : null;
        static Rgba? C(JsonElement e, string n) => e.ValueKind == JsonValueKind.Object && e.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? Rgba.Parse(v.GetString()) : null;

        PointColors? point = null; LineColors? line = null; PolygonColors? poly = null;
        if (st.TryGetProperty("point", out var p) && C(p, "color") is { } pc)
            point = new PointColors(pc, D(p, "radius") ?? 5, C(p, "strokeColor") ?? new Rgba(255, 255, 255, 1), D(p, "strokeWidth") ?? 1);
        if (st.TryGetProperty("line", out var l) && C(l, "color") is { } lc) line = new LineColors(lc, D(l, "width") ?? 2);
        if (st.TryGetProperty("polygon", out var g) && C(g, "fillColor") is { } gf)
            poly = new PolygonColors(gf, Math.Clamp(D(g, "fillOpacity") ?? 0.5, 0, 1), C(g, "strokeColor") ?? new Rgba(51, 51, 51, 1), D(g, "strokeWidth") ?? 1);
        if (point is null && line is null && poly is null) return null;

        var kind = "simple"; string? field = null; string? unsupported = null;
        var cats = new List<ColorCategory>(); var stops = new List<double>(); var colors = new List<Rgba>();
        if (entry.TryGetProperty("renderer", out var r) && r.ValueKind == JsonValueKind.Object && r.TryGetProperty("kind", out var k) && k.ValueKind == JsonValueKind.String)
        {
            kind = k.GetString() ?? "simple";
            field = r.TryGetProperty("field", out var f) && f.ValueKind == JsonValueKind.String ? f.GetString() : null;
            if (kind == "unique-values" && r.TryGetProperty("categories", out var cs) && cs.ValueKind == JsonValueKind.Array)
                foreach (var c in cs.EnumerateArray())
                {
                    var col = C(c, "color");
                    var val = c.ValueKind == JsonValueKind.Object && c.TryGetProperty("value", out var v) ? v.ValueKind == JsonValueKind.String ? v.GetString() : v.ValueKind == JsonValueKind.Number ? v.GetRawText() : null : null;
                    if (col is null || val is null) { unsupported = "a category has a color or value that could not be read"; break; }
                    cats.Add(new ColorCategory(val, col));
                }
            else if (kind == "class-breaks")
            {
                if (r.TryGetProperty("stops", out var ss) && ss.ValueKind == JsonValueKind.Array) foreach (var s in ss.EnumerateArray()) { if (s.ValueKind == JsonValueKind.Number) stops.Add(s.GetDouble()); else unsupported = "a break value is not a number"; }
                if (r.TryGetProperty("colors", out var cl) && cl.ValueKind == JsonValueKind.Array)
                    foreach (var c in cl.EnumerateArray())
                    {
                        var col = c.ValueKind == JsonValueKind.String ? Rgba.Parse(c.GetString()) : null;
                        if (col is null) unsupported = "a range color could not be read"; else colors.Add(col);
                    }
                if (unsupported is null && (stops.Count == 0 || colors.Count != stops.Count + 1 || stops.Zip(stops.Skip(1), (a, b) => b > a).Any(ok => !ok))) unsupported = "the ranges are not in order";
            }
            else if (kind != "simple") unsupported = kind == "time-bins" ? "colors by time are not copied" : $"the \"{kind}\" way of coloring is not copied";
        }
        return new LayerColors(point, line, poly, kind, field, cats, stops, colors, unsupported);
    }
}

/// <summary>What to build in Pro for one layer's colors, or why it stays as Pro draws it.</summary>
public sealed record ColorsToApply(string Kind, string? FieldName, IReadOnlyList<string> Problems)
{
    public static ColorsToApply For(LayerColors? colors, IReadOnlyList<LayerField> fields)
    {
        if (colors is null) return new ColorsToApply("none", null, Array.Empty<string>());
        if (colors.Unsupported is { } u) return new ColorsToApply("simple", null, new[] { "colors by value not copied: " + u });
        if (colors.Kind == "simple") return new ColorsToApply("simple", null, Array.Empty<string>());
        var matches = fields.Where(f => string.Equals(f.Name, colors.Field, StringComparison.OrdinalIgnoreCase)).ToList();
        if (matches.Count == 0) matches = fields.Where(f => f.Alias is not null && string.Equals(f.Alias, colors.Field, StringComparison.OrdinalIgnoreCase)).ToList();
        if (matches.Count != 1) return new ColorsToApply("simple", null, new[] { $"colors by value not copied: the field \"{colors.Field}\" could not be found on the layer in Pro" });
        if (colors.Kind == "class-breaks" && !matches[0].Numeric) return new ColorsToApply("simple", null, new[] { $"colors by range not copied: \"{colors.Field}\" is not a number field in Pro" });
        return new ColorsToApply(colors.Kind, matches[0].Name, Array.Empty<string>());
    }

    /// <summary>The largest double below the value, so no number falls between two ranges (the portal's ranges end just before the next stop).</summary>
    public static double NextBelow(double v)
    {
        if (!double.IsFinite(v)) return v;
        if (v == 0) return -double.Epsilon;
        var bits = BitConverter.DoubleToInt64Bits(v);
        return BitConverter.Int64BitsToDouble(v > 0 ? bits - 1 : bits + 1);
    }

    /// <summary>The label for a range, the same way the portal legend says it.</summary>
    public static string RangeLabel(IReadOnlyList<double> stops, int i) =>
        i == 0 ? "< " + Num(stops[0]) : i == stops.Count ? ">= " + Num(stops[i - 1]) : $"{Num(stops[i - 1])} to < {Num(stops[i])}";

    private static string Num(double d) => d.ToString("0.######", CultureInfo.InvariantCulture);
}
