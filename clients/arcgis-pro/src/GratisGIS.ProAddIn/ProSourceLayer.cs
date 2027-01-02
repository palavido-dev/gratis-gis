// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: written from the Pro SDK reference without Pro to compile in. Reads only; nothing here changes a row or a layer.
using System.Runtime.CompilerServices;
using ArcGIS.Core.Data;
using ArcGIS.Core.Geometry;
using ArcGIS.Desktop.Framework.Threading.Tasks;
using ArcGIS.Desktop.Mapping;
using GratisGIS.Client.Move;

namespace GratisGIS.ProAddIn;

/// <summary>
/// The source layer for the check of a copy: every row the export took (the layer's own definition query applies, as it did for the export),
/// with its values by field name and its shape in WGS84, snapped to the export's grid, as two dimensional well known binary. It only reads.
/// </summary>
internal sealed class ProSourceLayer : ISourceLayer
{
    private const int Batch = 2000;
    private readonly FeatureLayer _layer;
    private readonly CheckFieldPlan _plan;
    private readonly Grid _grid;
    private readonly string _gid;
    private readonly ProjectionTransformation? _transformation;
    private readonly bool _isWgs84;
    private bool _sawCurves;

    private ProSourceLayer(FeatureLayer layer, CheckFieldPlan plan, Grid grid, string gid, ProjectionTransformation? tr, bool isWgs84, bool hasShapes)
    {
        _layer = layer; _plan = plan; _grid = grid; _gid = gid; _transformation = tr; _isWgs84 = isWgs84; HasShapes = hasShapes;
    }

    public bool HasShapes { get; }
    public bool HasTrueCurves => _sawCurves;
    public IReadOnlyList<string> LeftOutFields => _plan.LeftOut;
    public CheckFieldPlan Plan => _plan;
    /// <summary>The datum transformation the shapes are projected with (null when the layer is already in WGS84). The vertex check reads the source with this same one.</summary>
    public ProjectionTransformation? Transformation => _transformation;

    /// <summary>
    /// The source as the check reads it. <paramref name="stepIdentity"/> is the datum step the person chose (as Pro's transformation is identified), or null when Pro picks
    /// its own, as the export did.
    /// </summary>
    public static Task<ProSourceLayer> CreateAsync(FeatureLayer layer, Grid grid, string? stepIdentity, IEnumerable<string> notCarried) =>
        QueuedTask.Run(() =>
        {
            using var fc = layer.GetFeatureClass();
            using var def = fc.GetDefinition();
            if (!def.HasGlobalID()) throw new InvalidOperationException("The layer has no GlobalID field, so its rows cannot be paired with the copy.");
            var gid = def.GetGlobalIDField();
            var shapeField = def.GetShapeField();
            var fields = def.GetFields()
                .Where(f => !string.Equals(f.Name, shapeField, StringComparison.OrdinalIgnoreCase) && f.FieldType != FieldType.Geometry)
                .Select(f => (f.Name, MoveCheckReader.Kind(f.FieldType))).ToList();
            var plan = CheckFields.Plan(fields, notCarried);
            var hasShapes = def.GetShapeType() != GeometryType.Unknown;

            var srcSr = def.GetSpatialReference();
            var isWgs84 = srcSr is not null && srcSr.Wkid == 4326;
            ProjectionTransformation? tr = null;
            if (hasShapes && !isWgs84 && srcSr is not null)
            {
                if (!string.IsNullOrWhiteSpace(stepIdentity) && !ShapeTransformation.IsNoStep(stepIdentity))
                {
                    foreach (var t in ProjectionTransformation.FindTransformations(srcSr, SpatialReferences.WGS84, null, -1, false))
                        if (ProShapeReader.Identify(t) == stepIdentity) { tr = t; break; }
                    if (tr is null) throw new InvalidOperationException("Pro does not offer the datum step you chose any more, so the shapes cannot be compared. Choose it again.");
                }
                else tr = ProjectionTransformation.Create(srcSr, SpatialReferences.WGS84);
            }
            return new ProSourceLayer(layer, plan, grid, gid, tr, isWgs84, hasShapes);
        });

    public Task<DateTimeOffset?> LatestEditAsync(CancellationToken ct) => Task.FromResult<DateTimeOffset?>(null);

    public async IAsyncEnumerable<SourceRow> ReadRowsAsync([EnumeratorCancellation] CancellationToken ct)
    {
        _sawCurves = false;
        using var cursor = await QueuedTask.Run(() => _layer.Search(new QueryFilter())).ConfigureAwait(false);
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            var batch = await QueuedTask.Run(() =>
            {
                var list = new List<SourceRow>();
                while (list.Count < Batch && cursor.MoveNext())
                {
                    using var r = cursor.Current;
                    list.Add(ToRow(r));
                }
                return list;
            }).ConfigureAwait(false);
            if (batch.Count == 0) yield break;
            foreach (var row in batch) yield return row;
        }
    }

    private SourceRow ToRow(Row r)
    {
        var id = Key(r[_gid]);
        var values = new Dictionary<string, object?>(StringComparer.Ordinal);
        foreach (var (name, kind) in _plan.Kinds)
        {
            var v = r[name];
            // A GUID is kept as lower case text with no braces, the way the portal holds it.
            if (kind == HashKind.Guid && v is not null and not DBNull) v = Key(v);
            values[name] = v is DBNull ? null : v;
        }
        byte[]? wkb = null;
        if (HasShapes && r is Feature f && f.GetShape() is { IsEmpty: false } shape) wkb = Wkb(shape);
        return new SourceRow(id, values, wkb);
    }

    private static string Key(object? v) => (v?.ToString() ?? "").Trim().Trim('{', '}').ToLowerInvariant();

    /// <summary>The bytes the hash refuses, for a shape that cannot be written. It reads as "cannot compare", never as "no shape".</summary>
    private static readonly byte[] Unwritable = { 0 };

    private byte[] Wkb(Geometry shape)
    {
        Geometry g;
        try { g = _isWgs84 ? shape : _transformation is not null ? GeometryEngine.Instance.ProjectEx(shape, _transformation) : GeometryEngine.Instance.Project(shape, SpatialReferences.WGS84); }
        catch (Exception) { return Unwritable; }
        if (g is null || g.IsEmpty) return Unwritable;
        (double X, double Y) S(double x, double y) => WkbWriter.Snap(_grid, x, y);
        switch (g)
        {
            case MapPoint p: { var (x, y) = S(p.X, p.Y); return WkbWriter.Point(x, y); }
            case Multipoint mp: return WkbWriter.MultiPoint(mp.Points.Select(p => S(p.X, p.Y)).ToList());
            case Polyline line:
            {
                var parts = new List<IReadOnlyList<(double X, double Y)>>();
                foreach (var part in line.Parts)
                {
                    var pts = Vertices(part, out var curved);
                    if (curved) { _sawCurves = true; return Unwritable; }
                    parts.Add(pts);
                }
                return parts.Count == 0 ? Unwritable : WkbWriter.MultiLine(parts);
            }
            case Polygon poly:
            {
                var rings = new List<(IReadOnlyList<(double X, double Y)> Ring, bool IsHole)>();
                foreach (var part in poly.Parts)
                {
                    var pts = Vertices(part, out var curved);
                    if (curved) { _sawCurves = true; return Unwritable; }
                    // Esri writes an exterior ring clockwise and a hole counter clockwise.
                    rings.Add((pts, SignedArea(pts) > 0));
                }
                return WkbWriter.MultiPolygon(rings) ?? Unwritable;
            }
            default: return Unwritable;
        }

        List<(double X, double Y)> Vertices(ReadOnlySegmentCollection part, out bool curved)
        {
            curved = false;
            var pts = new List<(double X, double Y)>();
            foreach (var seg in part)
            {
                if (seg.SegmentType != SegmentType.Line) { curved = true; return pts; }
                if (pts.Count == 0) pts.Add(S(seg.StartPoint.X, seg.StartPoint.Y));
                pts.Add(S(seg.EndPoint.X, seg.EndPoint.Y));
            }
            return pts;
        }
    }

    private static double SignedArea(IReadOnlyList<(double X, double Y)> ring)
    {
        double a = 0;
        for (var i = 0; i + 1 < ring.Count; i++) a += ring[i].X * ring[i + 1].Y - ring[i + 1].X * ring[i].Y;
        return a / 2;
    }
}
