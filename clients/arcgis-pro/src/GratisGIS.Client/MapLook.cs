// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Globalization;
using System.Text.Json;

namespace GratisGIS.Client;

/// <summary>One test of a portal layer filter, such as "Status = Open".</summary>
public sealed record FilterClause(string Field, string Op, string Value);

/// <summary>A portal layer filter: every test must match ("all") or at least one ("any").</summary>
public sealed record LayerFilter(string Combinator, IReadOnlyList<FilterClause> Clauses);

/// <summary>What a portal map says about when and which features of a layer show: its filter and its zoom limits.</summary>
/// <param name="NotCopied">What else narrows the features on the portal map that Pro cannot do (a time window, a boundary clip, a relate filter). Each is named, never dropped silently.</param>
public sealed record LayerLook(LayerFilter? Filter, double? MinZoom, double? MaxZoom, IReadOnlyList<string>? NotCopied = null)
{
    public bool IsEmpty => Filter is null && MinZoom is null && MaxZoom is null && (NotCopied is null || NotCopied.Count == 0);

    /// <summary>Reads the filter and scale of a portal map layer entry. Anything that is not clearly there is left out.</summary>
    public static LayerLook? Read(JsonElement entry) => Read(entry, Array.Empty<JsonElement>());

    /// <summary>
    /// As above, and the zoom limits are narrowed by every group the layer sits in, as the portal does: the highest of the minimums and the
    /// lowest of the maximums. <paramref name="parentGroups"/> runs from the layer's own group outward.
    /// </summary>
    public static LayerLook? Read(JsonElement entry, IReadOnlyList<JsonElement> parentGroups)
    {
        LayerFilter? filter = null;
        if (entry.TryGetProperty("filter", out var f) && f.ValueKind == JsonValueKind.Object && f.TryGetProperty("clauses", out var cs) && cs.ValueKind == JsonValueKind.Array && cs.GetArrayLength() > 0)
        {
            var list = new List<FilterClause>();
            foreach (var c in cs.EnumerateArray())
            {
                string? S(string n) => c.ValueKind == JsonValueKind.Object && c.TryGetProperty(n, out var v) ? v.ValueKind == JsonValueKind.String ? v.GetString() : v.ValueKind == JsonValueKind.Number ? v.GetRawText() : null : null;
                list.Add(new FilterClause(S("field") ?? "", S("op") ?? "", S("value") ?? ""));
            }
            var comb = f.TryGetProperty("combinator", out var cb) && cb.ValueKind == JsonValueKind.String ? cb.GetString() ?? "all" : "all";
            filter = new LayerFilter(comb, list);
        }
        double? min = null, max = null;
        if (entry.TryGetProperty("scale", out var sc) && sc.ValueKind == JsonValueKind.Object)
        {
            if (sc.TryGetProperty("minZoom", out var mn) && mn.ValueKind == JsonValueKind.Number) min = mn.GetDouble();
            if (sc.TryGetProperty("maxZoom", out var mx) && mx.ValueKind == JsonValueKind.Number) max = mx.GetDouble();
        }
        foreach (var g in parentGroups)
            if (g.ValueKind == JsonValueKind.Object && g.TryGetProperty("scale", out var gs) && gs.ValueKind == JsonValueKind.Object)
            {
                if (gs.TryGetProperty("minZoom", out var gmn) && gmn.ValueKind == JsonValueKind.Number) min = min is null ? gmn.GetDouble() : Math.Max(min.Value, gmn.GetDouble());
                if (gs.TryGetProperty("maxZoom", out var gmx) && gmx.ValueKind == JsonValueKind.Number) max = max is null ? gmx.GetDouble() : Math.Min(max.Value, gmx.GetDouble());
            }
        var other = new List<string>();
        if (entry.TryGetProperty("timeFilter", out var tf) && tf.ValueKind == JsonValueKind.Object) other.Add("time window not copied: Pro shows every feature whatever its time");
        if (entry.TryGetProperty("boundaryFilterItemId", out var bf) && bf.ValueKind == JsonValueKind.String && !string.IsNullOrEmpty(bf.GetString())) other.Add("boundary clip not copied: Pro also shows features outside the boundary");
        if (entry.TryGetProperty("source", out var src) && src.ValueKind == JsonValueKind.Object && src.TryGetProperty("via", out var via) && via.ValueKind == JsonValueKind.Object) other.Add("relate filter not copied: Pro also shows features the portal map leaves out");
        var look = new LayerLook(filter, min, max, other);
        return look.IsEmpty ? null : look;
    }
}

/// <summary>A field of the layer as Pro sees it.</summary>
public sealed record LayerField(string Name, string? Alias, FilterFieldKind Kind)
{
    public bool Numeric => Kind == FilterFieldKind.Number;
}

/// <summary>What a layer field holds, as far as a filter needs to know. Dates and anything else are "Other": the portal compares those its own way.</summary>
public enum FilterFieldKind { Text, Number, Other }

/// <summary>The where clause for Pro, or the plain reason the filter cannot be copied. Never both.</summary>
public sealed record FilterOutcome(string? Where, string? Problem);

/// <summary>
/// A portal filter as a definition query for the layer in Pro. A filter that cannot be said exactly is not applied at all and the reason is
/// returned: half of one would show more than the portal map shows. A field that is not known for certain is not a match.
/// </summary>
public static class FilterToSql
{
    public static FilterOutcome Translate(LayerFilter filter, IReadOnlyList<LayerField> fields)
    {
        if (filter.Clauses.Count == 0) return new FilterOutcome(null, null);
        if (filter.Combinator is not ("all" or "any")) return new FilterOutcome(null, $"the filter joins its tests with \"{filter.Combinator}\", which Pro cannot copy");
        var parts = new List<string>();
        foreach (var c in filter.Clauses)
        {
            // The portal ignores a test that names no field, so a blank test adds nothing there and must add nothing here.
            if (string.IsNullOrWhiteSpace(c.Field)) continue;
            var matches = fields.Where(f => string.Equals(f.Name, c.Field, StringComparison.OrdinalIgnoreCase)).ToList();
            if (matches.Count == 0) matches = fields.Where(f => f.Alias is not null && string.Equals(f.Alias, c.Field, StringComparison.OrdinalIgnoreCase)).ToList();
            if (matches.Count != 1 || !Column(matches[0].Name)) return Fail($"the field \"{c.Field}\" could not be found on the layer in Pro");
            var f = matches[0];
            var col = f.Name;
            var raw = c.Value ?? "";
            // The portal compares dates and other kinds of field by its own rules (text, or by day). Only text and numbers are copied exactly.
            if (f.Kind == FilterFieldKind.Other && c.Op is not ("is-null" or "is-not-null"))
                return Fail($"\"{c.Field}\" is not a text or number field, and the portal compares it its own way");
            var isNumber = double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out var num) && double.IsFinite(num) && raw.Trim().Length > 0;
            switch (c.Op)
            {
                case "==":
                case "!=":
                {
                    if (f.Numeric && !isNumber) return Fail($"\"{c.Field}\" is a number field but the filter compares it to \"{raw}\"");
                    // The portal matches the stored text exactly, so "5.0" never equals 5. Only a number written the plain way is the same test.
                    if (f.Numeric && num.ToString("R", CultureInfo.InvariantCulture) != raw) return Fail($"\"{raw}\" is not written the way the portal stores the number, so the portal's text match cannot be copied exactly");
                    var lit = f.Numeric ? num.ToString("R", CultureInfo.InvariantCulture) : Quote(raw);
                    // "is not" includes features with no value; SQL <> does not.
                    parts.Add(c.Op == "==" ? $"{col} = {lit}" : $"({col} <> {lit} OR {col} IS NULL)");
                    break;
                }
                case ">": case ">=": case "<": case "<=":
                    if (!f.Numeric) return Fail($"\"{c.Field}\" is a text field, and the portal compares text as numbers here");
                    if (!isNumber) return Fail($"\"{raw}\" is not a number");
                    parts.Add($"{col} {c.Op} {num.ToString("R", CultureInfo.InvariantCulture)}");
                    break;
                case "contains":
                case "not-contains":
                {
                    // The portal's own feature server takes LIKE on text fields only, and UPPER on a field, never on text.
                    if (f.Kind != FilterFieldKind.Text) return Fail($"\"{c.Field}\" is not a text field, and a \"contains\" test on it cannot be copied");
                    var pattern = Quote("%" + Escape(raw.ToUpperInvariant()) + "%");
                    parts.Add(c.Op == "contains"
                        ? $"UPPER({col}) LIKE {pattern} ESCAPE '\\'"
                        : $"({col} IS NULL OR UPPER({col}) NOT LIKE {pattern} ESCAPE '\\')");
                    break;
                }
                case "is-null": parts.Add($"{col} IS NULL"); break;
                case "is-not-null": parts.Add($"{col} IS NOT NULL"); break;
                default: return Fail($"the \"{c.Op}\" test cannot be copied");
            }
        }
        if (parts.Count == 0) return new FilterOutcome(null, null);
        var glue = filter.Combinator == "any" ? " OR " : " AND ";
        return new FilterOutcome(parts.Count == 1 ? parts[0] : string.Join(glue, parts.Select(p => "(" + p + ")")), null);
    }

    private static FilterOutcome Fail(string why) => new(null, why);
    private static string Quote(string s) => "'" + s.Replace("'", "''") + "'";
    private static string Escape(string s) => s.Replace("\\", "\\\\").Replace("%", "\\%").Replace("_", "\\_");
    private static bool Column(string n) => n.Length > 0 && char.IsLetter(n[0]) && n.All(ch => char.IsLetterOrDigit(ch) || ch == '_') && n.All(ch => ch < 128);
}

/// <summary>The portal's zoom limits for a layer as the scale limits Pro uses. Pro's min scale is the zoomed out end.</summary>
public static class ScaleLimits
{
    /// <summary>Zero means no limit, which is what Pro calls it too.</summary>
    public static (double MinScale, double MaxScale) ForZoom(double? minZoom, double? maxZoom, double latitudeDeg) =>
        (minZoom is > 0 ? MapOpen.ScaleForZoom(minZoom.Value, latitudeDeg) : 0,
         maxZoom is > 0 and < 22 ? MapOpen.ScaleForZoom(maxZoom.Value, latitudeDeg) : 0);
}

/// <summary>What to set on one opened layer in Pro, and what could not be set (with the reason).</summary>
public sealed record LookToApply(string? Where, double MinScale, double MaxScale, IReadOnlyList<string> Problems)
{
    public static LookToApply For(LayerLook? look, IReadOnlyList<LayerField> fields, double? latitude)
    {
        if (look is null) return new LookToApply(null, 0, 0, Array.Empty<string>());
        var problems = new List<string>();
        if (look.NotCopied is { Count: > 0 } nc) problems.AddRange(nc);
        string? where = null;
        if (look.Filter is { } f)
        {
            var o = FilterToSql.Translate(f, fields);
            if (o.Problem is not null) problems.Add("filter not copied: " + o.Problem);
            else where = o.Where;
        }
        double min = 0, max = 0;
        if (look.MinZoom is not null || look.MaxZoom is not null)
        {
            if (latitude is null) problems.Add("zoom limits not copied: the map has no center to work the scale from");
            else (min, max) = ScaleLimits.ForZoom(look.MinZoom, look.MaxZoom, latitude.Value);
        }
        return new LookToApply(where, min, max, problems);
    }
}
