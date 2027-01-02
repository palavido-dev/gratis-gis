// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client.Move;

/// <summary>One shape read from one side: the shape, or the plain reason there is none. A row with no shape on a layer with shapes is a null shape and a reason, never a guess.</summary>
public sealed record ShapeRead(ShapeParts? Shape, string? Why = null);

/// <summary>What a shape reader says about itself, before any row is read. Anything left null is unknown, and unknown blocks.</summary>
/// <param name="HasZ">Whether the layer stores Z values. False only when the layer says it has none.</param>
/// <param name="HasM">Whether the layer stores M values.</param>
/// <param name="CoordinateSystem">The coordinate system the shapes are given in, as a plain code such as "EPSG:4326". Both readers must give the same one.</param>
/// <param name="Transformation">The datum transformation used to get there, by name, or "none" when there was none. The source's must be the transformation the export used; the portal's side is already in the export's coordinates.</param>
public sealed record ShapeReaderFacts(bool? HasZ, bool? HasM, string? CoordinateSystem, string? Transformation);

/// <summary>
/// Reads the shape of one row, by its id (the normalized row id), from one side. Read only: no edit session, no lock left behind.
/// <para>The contract, for every implementation, and the Pro one above all (a reader that breaks it can make a different shape look the same):</para>
/// <list type="bullet">
/// <item>The same coordinates as the export: the same projection AND the same datum transformation the export used (degrees of longitude and latitude). <see cref="Facts"/> says which.</item>
/// <item>Two dimensional only. A shape with Z or M is refused with <c>ShapeRead(null, reason)</c>, never read without them: dropping them would let a row whose height differs look equal. <see cref="Facts"/> has to say the layer has neither, and unknown blocks every row.</item>
/// <item>The parts and rings in the order and orientation of the portal's GeoJSON, with the closing vertex kept: a polygon is one part, its outer ring first, then its holes; a multipart polygon is one part per polygon; a line is one path per part; a single point is kind 1 and a multipoint, even of one point, is kind 4 with one part per point.</item>
/// <item>A row with no shape, an empty shape, or a shape it cannot give in this form is <c>ShapeRead(null, reason)</c>. It never guesses and never repairs.</item>
/// </list>
/// </summary>
public interface IShapeReader
{
    ShapeReaderFacts Facts { get; }
    Task<ShapeRead> ReadAsync(string id, CancellationToken ct);
}

/// <summary>A reader that can fetch many rows in one go. The fallback tells it which rows it is about to read, so a portal is asked in batches and not row by row.</summary>
public interface IPreparesShapes
{
    Task PrepareAsync(IReadOnlyList<string> ids, CancellationToken ct);
}

/// <summary>
/// The shapes of a GeoJSON geometry as <see cref="ShapeParts"/>, for the portal's side of the shape fallback. A point is one part with one vertex, a
/// multipoint has one part per point, a line is one part with one path, a multiline one part per line, a polygon one part with its rings (outer ring
/// first, then holes), a multipolygon one part per polygon. The source's reader must give the same layout. A coordinate with a third or fourth
/// number (Z or M) is not compared. Nothing here guesses: anything it does not understand is a reason, not a shape.
/// </summary>
public static class ShapeGeoJson
{
    /// <summary>What a reader of the portal's GeoJSON says about itself: the portal stores two dimensional WGS84 shapes, and the export is already in them.</summary>
    public static readonly ShapeReaderFacts PortalFacts = new(false, false, "EPSG:4326", ShapeTransformation.None);

    public static ShapeRead Parse(JsonElement geometry)
    {
        if (geometry.ValueKind == JsonValueKind.Null || geometry.ValueKind == JsonValueKind.Undefined) return new ShapeRead(null, "the row has no shape");
        if (geometry.ValueKind != JsonValueKind.Object || !geometry.TryGetProperty("type", out var t) || t.ValueKind != JsonValueKind.String
            || !geometry.TryGetProperty("coordinates", out var c) || c.ValueKind != JsonValueKind.Array)
            return new ShapeRead(null, "the shape is not in a form the check reads");
        try
        {
            switch (t.GetString())
            {
                case "Point": return Ok(1, new[] { Part(Ring(new[] { c })) });
                case "MultiPoint": return Ok(4, c.EnumerateArray().Select(p => Part(Ring(new[] { p }))).ToList());
                case "LineString": return Ok(2, new[] { Part(Ring(c.EnumerateArray())) });
                case "MultiLineString": return Ok(2, c.EnumerateArray().Select(l => Part(Ring(l.EnumerateArray()))).ToList());
                case "Polygon": return Ok(3, new[] { Part(c.EnumerateArray().Select(r => Ring(r.EnumerateArray())).ToArray()) });
                case "MultiPolygon": return Ok(3, c.EnumerateArray().Select(poly => Part(poly.EnumerateArray().Select(r => Ring(r.EnumerateArray())).ToArray())).ToList());
                default: return new ShapeRead(null, $"the shape type {t.GetString()} is not compared");
            }
        }
        catch (FormatException e) { return new ShapeRead(null, e.Message); }
        catch (InvalidOperationException) { return new ShapeRead(null, "the shape is not in a form the check reads"); }
    }

    private static ShapeRead Ok(int kind, IReadOnlyList<IReadOnlyList<IReadOnlyList<(double X, double Y)>>> parts) => new(new ShapeParts(kind, parts));

    private static IReadOnlyList<IReadOnlyList<(double X, double Y)>> Part(params IReadOnlyList<(double X, double Y)>[] rings) => rings;

    private static IReadOnlyList<(double X, double Y)> Ring(IEnumerable<JsonElement> vertices)
    {
        var l = new List<(double X, double Y)>();
        foreach (var v in vertices)
        {
            if (v.ValueKind != JsonValueKind.Array) throw new FormatException("a vertex is not a pair of numbers");
            var n = v.GetArrayLength();
            if (n > 2) throw new FormatException("the shape has Z or M values, which are not compared");
            if (n < 2) throw new FormatException("a vertex is not a pair of numbers");
            var a = v[0]; var b = v[1];
            if (a.ValueKind != JsonValueKind.Number || b.ValueKind != JsonValueKind.Number) throw new FormatException("a vertex is not a pair of numbers");
            l.Add((a.GetDouble(), b.GetDouble()));
        }
        return l;
    }
}

/// <summary>
/// Settles the rows whose shape hashes differ, vertex by vertex, by reading each row's shape from both sides. At most <see cref="MaxRows"/> rows are
/// read in one check (each is a read from the portal and from the source); the rest are left out of the answer, so the report keeps them as waiting
/// for a shape check and not as matching. A read that fails, a shape that is missing on one side, or a distance that is not a number is "cannot
/// compare" with the reason. Only a cancel stops the whole run. Read only on both sides.
/// </summary>
public sealed class ShapeFallback : IShapeChecker
{
    public const int DefaultMaxRows = 2000;
    private readonly IShapeReader _source;
    private readonly IShapeReader _portal;
    private readonly Func<(double X, double Y), (double X, double Y), double> _distance;
    private readonly double _toleranceMeters;
    private readonly string _exportTransformation;

    public int MaxRows { get; }

    /// <param name="distance">Ground metres between a vertex and its pair: <see cref="ShapeCompare.Degrees"/> for the export's coordinates.</param>
    /// <param name="toleranceMeters">0.01 for 1 cm.</param>
    /// <param name="exportTransformation">The datum transformation the export used, by name ("none" when there was none). The source reader has to say it used this one.</param>
    public ShapeFallback(IShapeReader source, IShapeReader portal, Func<(double X, double Y), (double X, double Y), double> distance, double toleranceMeters, string exportTransformation, int maxRows = DefaultMaxRows)
    {
        _source = source; _portal = portal; _distance = distance; _toleranceMeters = toleranceMeters; _exportTransformation = exportTransformation; MaxRows = maxRows;
    }

    /// <summary>Null when both readers state what the comparison needs, else the plain reason no row can be compared. Unknown is never fine.</summary>
    internal string? FactsProblem()
    {
        static string? Side(string name, ShapeReaderFacts f)
        {
            if (f.HasZ != false) return $"{name} does not say that its layer has no Z values";
            if (f.HasM != false) return $"{name} does not say that its layer has no M values";
            if (string.IsNullOrWhiteSpace(f.CoordinateSystem)) return $"{name} does not say which coordinate system its shapes are in";
            return null;
        }
        var bad = Side("the source", _source.Facts) ?? Side("GratisGIS", _portal.Facts);
        if (bad is not null) return bad;
        if (!string.Equals(_source.Facts.CoordinateSystem!.Trim(), _portal.Facts.CoordinateSystem!.Trim(), StringComparison.OrdinalIgnoreCase))
            return "the two sides give their shapes in different coordinate systems";
        if (string.IsNullOrWhiteSpace(_exportTransformation) || !string.Equals(_source.Facts.Transformation?.Trim(), _exportTransformation.Trim(), StringComparison.OrdinalIgnoreCase))
            return "the source's shapes were not read with the datum transformation the export used";
        return null;
    }

    public async Task<IReadOnlyDictionary<string, ShapeResult>> CheckAsync(IReadOnlyList<string> ids, CancellationToken ct)
    {
        var results = new Dictionary<string, ShapeResult>(StringComparer.Ordinal);
        // Before any row: what the readers say about themselves. If it does not hold, no row is compared and every row says why.
        if (FactsProblem() is { } problem)
        {
            foreach (var id in ids.OrderBy(i => i, StringComparer.Ordinal).Take(Math.Max(MaxRows, 0)))
                results[id] = new ShapeResult(ShapeOutcome.CannotCompare, null, "shapes were not compared because " + problem);
            return results;
        }
        var chosen = ids.OrderBy(i => i, StringComparer.Ordinal).Take(Math.Max(MaxRows, 0)).ToList();
        // A reader that can fetch in batches is told which rows come, once. If that fails, no row is read one by one against the same failure.
        foreach (var reader in new[] { _source, _portal })
        {
            if (reader is not IPreparesShapes prep) continue;
            try { await prep.PrepareAsync(chosen, ct).ConfigureAwait(false); }
            catch (OperationCanceledException) { throw; }
            catch (Exception e)
            {
                var why = "shapes could not be read: " + (ReportText.Clean(e.Message) is { Length: > 0 } m ? m : "no reason was given");
                foreach (var id in chosen) results[id] = new ShapeResult(ShapeOutcome.CannotCompare, null, why);
                return results;
            }
        }
        foreach (var id in chosen)
        {
            ct.ThrowIfCancellationRequested();
            ShapeRead s, p;
            try
            {
                s = await _source.ReadAsync(id, ct).ConfigureAwait(false);
                p = await _portal.ReadAsync(id, ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception e)
            {
                results[id] = new ShapeResult(ShapeOutcome.CannotCompare, null, "a shape could not be read: " + (ReportText.Clean(e.Message) is { Length: > 0 } m ? m : "no reason was given"));
                continue;
            }
            if (s.Shape is null || p.Shape is null)
            {
                var side = s.Shape is null ? "the source: " + (s.Why ?? "no shape") : "GratisGIS: " + (p.Why ?? "no shape");
                results[id] = new ShapeResult(ShapeOutcome.CannotCompare, null, "no shape from " + ReportText.Clean(side));
                continue;
            }
            results[id] = ShapeCompare.Compare(s.Shape, p.Shape, _distance, _toleranceMeters);
        }
        return results;
    }
}
