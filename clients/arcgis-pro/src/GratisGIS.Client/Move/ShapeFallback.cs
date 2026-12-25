// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client.Move;

/// <summary>One shape read from one side: the shape, or the plain reason there is none. A row with no shape on a layer with shapes is a null shape and a reason, never a guess.</summary>
public sealed record ShapeRead(ShapeParts? Shape, string? Why = null);

/// <summary>Reads the shape of one row, by its id, from one side, in the coordinates both sides share (the export's, degrees of longitude and latitude). Read only.</summary>
public interface IShapeReader
{
    Task<ShapeRead> ReadAsync(string id, CancellationToken ct);
}

/// <summary>
/// The shapes of a GeoJSON geometry as <see cref="ShapeParts"/>, for the portal's side of the shape fallback. A point is one part with one vertex, a
/// multipoint has one part per point, a line is one part with one path, a multiline one part per line, a polygon one part with its rings (outer ring
/// first, then holes), a multipolygon one part per polygon. The source's reader must give the same layout. A coordinate with a third or fourth
/// number (Z or M) is not compared. Nothing here guesses: anything it does not understand is a reason, not a shape.
/// </summary>
public static class ShapeGeoJson
{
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
                case "MultiPoint": return Ok(1, c.EnumerateArray().Select(p => Part(Ring(new[] { p }))).ToList());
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

    public int MaxRows { get; }

    /// <param name="distance">Ground metres between a vertex and its pair: <see cref="ShapeCompare.Degrees"/> for the export's coordinates.</param>
    /// <param name="toleranceMeters">0.01 for 1 cm.</param>
    public ShapeFallback(IShapeReader source, IShapeReader portal, Func<(double X, double Y), (double X, double Y), double> distance, double toleranceMeters, int maxRows = DefaultMaxRows)
    {
        _source = source; _portal = portal; _distance = distance; _toleranceMeters = toleranceMeters; MaxRows = maxRows;
    }

    public async Task<IReadOnlyDictionary<string, ShapeResult>> CheckAsync(IReadOnlyList<string> ids, CancellationToken ct)
    {
        var results = new Dictionary<string, ShapeResult>(StringComparer.Ordinal);
        foreach (var id in ids.OrderBy(i => i, StringComparer.Ordinal).Take(Math.Max(MaxRows, 0)))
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
                results[id] = new ShapeResult(ShapeOutcome.CannotCompare, null, "a shape could not be read: " + (e.Message.Length > 0 ? e.Message : "no reason was given"));
                continue;
            }
            if (s.Shape is null || p.Shape is null)
            {
                var side = s.Shape is null ? "the source: " + (s.Why ?? "no shape") : "GratisGIS: " + (p.Why ?? "no shape");
                results[id] = new ShapeResult(ShapeOutcome.CannotCompare, null, "no shape from " + side);
                continue;
            }
            results[id] = ShapeCompare.Compare(s.Shape, p.Shape, _distance, _toleranceMeters);
        }
        return results;
    }
}
