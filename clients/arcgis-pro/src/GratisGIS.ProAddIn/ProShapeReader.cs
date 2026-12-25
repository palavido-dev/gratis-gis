// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: written from the Pro SDK reference without Pro to compile in. Not wired to any button.
using ArcGIS.Core.Data;
using ArcGIS.Core.Geometry;
using ArcGIS.Desktop.Framework.Threading.Tasks;
using GratisGIS.Client.Move;

namespace GratisGIS.ProAddIn;

/// <summary>
/// The source side of the shape fallback: reads the shape of one row of the SDE feature class by its GlobalID, in the coordinates the export used,
/// and hands it over as plain numbers (<see cref="ShapeParts"/>) for the rules in <see cref="ShapeFallback"/>. Read only: it opens a search cursor on
/// one row and writes, locks and edits nothing. The contract it keeps is written on <see cref="IShapeReader"/>; the rules that judge what it reads
/// are tested without Pro.
///
/// Nothing here is allowed to guess. A row with no shape, an empty shape, a shape with Z or M values, a curve, or a ring that cannot be placed under a
/// polygon is <c>ShapeRead(null, reason)</c>, so the row stays in the list of rows that differ and is never counted as a match.
///
/// To be proven on a real layer (Pro test list): the ring order and direction against the portal's GeoJSON (a polygon the portal gives with its outer
/// ring the other way round shows as different, which is safe but noisy), and that the projection uses the same transformation as the export.
/// </summary>
internal sealed class ProShapeReader : IShapeReader
{
    private readonly FeatureClass _fc;
    private readonly string _globalIdField;
    private readonly ProjectionTransformation? _transformation;
    private readonly bool _hasZ;
    private readonly bool _hasM;

    private ProShapeReader(FeatureClass featureClass, ProjectionTransformation? transformation, string globalIdField, bool hasZ, bool hasM, ShapeReaderFacts facts)
    {
        _fc = featureClass;
        _transformation = transformation;
        _globalIdField = globalIdField;
        _hasZ = hasZ;
        _hasM = hasM;
        Facts = facts;
    }

    /// <summary>
    /// Builds the reader on Pro's worker thread, where the layer definition may be read. The facts come from what the reader will really do:
    /// the class's own spatial reference and the transformation object, never from a name the caller passes. Without a way to reach WGS 84
    /// (State Plane or NAD83 with no transformation, a transformation that starts or ends elsewhere) the coordinate system is left null, which
    /// blocks every row with a reason, so shapes in other units are never labelled as degrees.
    /// </summary>
    /// <param name="featureClass">The source feature class, already open.</param>
    /// <param name="transformation">The datum transformation the export used, as a Pro object, or null when the layer is already in WGS 84.</param>
    public static Task<ProShapeReader> CreateAsync(FeatureClass featureClass, ProjectionTransformation? transformation) =>
        QueuedTask.Run(() =>
        {
            using var def = featureClass.GetDefinition();
            var sr = def.GetSpatialReference();
            string? system = null;
            string? name = null;
            if (transformation is null)
            {
                if (sr is not null && sr.Wkid == 4326) { system = "EPSG:4326"; name = "none"; }
            }
            else
            {
                var from = transformation.InputSpatialReference;
                var to = transformation.OutputSpatialReference;
                if (sr is not null && from is not null && to is not null && sr.Wkid != 0 && from.Wkid == sr.Wkid && to.Wkid == 4326)
                {
                    system = "EPSG:4326";
                    name = Identify(transformation);
                }
            }
            string gid = "";
            if (def.HasGlobalID()) gid = def.GetGlobalIDField();
            // A name that is not a plain identifier would need quoting that differs by database: refused, so the layer is blocked with a reason, never guessed.
            if (!System.Text.RegularExpressions.Regex.IsMatch(gid, "^[A-Za-z_][A-Za-z0-9_]*$")) gid = "";
            return new ProShapeReader(featureClass, transformation, gid, def.HasZ(), def.HasM(), new ShapeReaderFacts(def.HasZ(), def.HasM(), system, name));
        });

    /// <summary>
    /// A transformation by what it really is, since Pro gives it no name: the datum step's own JSON (which holds the WKID of a single step and every step
    /// of a composite one), the coordinate systems it runs from and to (which give its direction), or, when no datum step is used, the two coordinate systems it joins. The export has to
    /// record its transformation with this same text, or the shapes are refused as "cannot compare": two texts that differ are never taken as the same.
    /// </summary>
    internal static string Identify(ProjectionTransformation transformation)
    {
        var join = $"{transformation.InputSpatialReference?.Wkid} to {transformation.OutputSpatialReference?.Wkid}";
        var step = transformation.Transformation;
        // The direction is carried by the two coordinate systems (from, to); DatumTransformation itself has no Forward in the 3.8 SDK.
        return step is null ? $"no datum step, {join}" : $"{join}, {step.ToJson()}";
    }

    public ShapeReaderFacts Facts { get; }

    public Task<ShapeRead> ReadAsync(string id, CancellationToken ct) =>
        QueuedTask.Run(() =>
        {
            ct.ThrowIfCancellationRequested();
            if (_globalIdField.Length == 0) return new ShapeRead(null, "the layer has no GlobalID field to find the row by");
            if (!Guid.TryParse(RowComparison.NormalizeId(id), out var guid)) return new ShapeRead(null, "the row id is not a GlobalID");
            // The id came through Guid.TryParse, so it holds only hex digits and dashes: it cannot carry anything else into the where clause.
            var filter = new QueryFilter { WhereClause = $"{_globalIdField} = '{{{guid.ToString().ToUpperInvariant()}}}'" };
            using var cursor = _fc.Search(filter, false);
            if (!cursor.MoveNext()) return new ShapeRead(null, "the row is not in the source");
            using var row = cursor.Current;
            if (row is not Feature feature) return new ShapeRead(null, "the row has no shape");
            var shape = feature.GetShape();
            if (cursor.MoveNext())
            {
                cursor.Current.Dispose();
                return new ShapeRead(null, "more than one row has this GlobalID in the source");
            }
            return Convert(shape);
        });

    /// <summary>The shape as plain numbers in WGS 84, or the reason it could not be. Public to the add-in so it can be reused by the export check.</summary>
    internal ShapeRead Convert(Geometry? shape)
    {
        if (shape is null || shape.IsEmpty) return new ShapeRead(null, "the row has no shape");
        if (shape.HasZ || shape.HasM) return new ShapeRead(null, "the shape has Z or M values, which are not compared");
        if (shape is Multipart { HasCurves: true }) return new ShapeRead(null, "the shape has curves, which are not compared");
        Geometry projected;
        try { projected = _transformation is null ? shape : GeometryEngine.Instance.ProjectEx(shape, _transformation); }
        catch (Exception e) { return new ShapeRead(null, "the shape could not be projected: " + ReportText.Clean(e.Message, 120)); }
        if (projected is null || projected.IsEmpty) return new ShapeRead(null, "the shape could not be projected");
        switch (projected)
        {
            case MapPoint p:
                return Finite(new ShapeParts(1, new[] { Part(Ring(new[] { p })) }));
            case Multipoint mp:
                return Finite(new ShapeParts(4, mp.Points.Select(p => Part(Ring(new[] { p }))).ToList()));
            case Polyline line:
                return Finite(new ShapeParts(2, Parts(line).Select(r => Part(r)).ToList()));
            case Polygon poly:
                return Polygon(poly);
            default:
                return new ShapeRead(null, "this kind of shape is not compared");
        }
    }

    private static ShapeRead Polygon(Polygon poly)
    {
        // Each outer ring starts a polygon and the holes that follow it belong to it. A hole before any outer ring cannot be placed: not guessed.
        var polygons = new List<List<IReadOnlyList<(double X, double Y)>>>();
        var rings = Parts(poly);
        for (var i = 0; i < rings.Count; i++)
        {
            if (poly.IsExteriorRing(i)) polygons.Add(new List<IReadOnlyList<(double X, double Y)>> { rings[i] });
            else if (polygons.Count > 0) polygons[^1].Add(rings[i]);
            else return new ShapeRead(null, "a ring of the polygon could not be placed under an outer ring");
        }
        return Finite(new ShapeParts(3, polygons.Select(p => (IReadOnlyList<IReadOnlyList<(double X, double Y)>>)p).ToList()));
    }

    /// <summary>One list of vertices per part, the first segment's start and then every segment's end, so a ring keeps its closing vertex.</summary>
    private static List<IReadOnlyList<(double X, double Y)>> Parts(Multipart m)
    {
        var all = new List<IReadOnlyList<(double X, double Y)>>();
        foreach (var part in m.Parts)
        {
            var v = new List<(double X, double Y)>();
            foreach (var seg in part)
            {
                if (v.Count == 0) v.Add((seg.StartPoint.X, seg.StartPoint.Y));
                v.Add((seg.EndPoint.X, seg.EndPoint.Y));
            }
            all.Add(v);
        }
        return all;
    }

    private static IReadOnlyList<(double X, double Y)> Ring(IEnumerable<MapPoint> points) => points.Select(p => (p.X, p.Y)).ToList();

    private static IReadOnlyList<IReadOnlyList<(double X, double Y)>> Part(params IReadOnlyList<(double X, double Y)>[] rings) => rings;

    /// <summary>A coordinate that is not a finite number is no position: the shape is refused, never compared.</summary>
    private static ShapeRead Finite(ShapeParts s) =>
        s.Parts.All(p => p.All(r => r.All(v => double.IsFinite(v.X) && double.IsFinite(v.Y)))) ? new ShapeRead(s) : new ShapeRead(null, "the shape holds a coordinate that is not a number");
}
