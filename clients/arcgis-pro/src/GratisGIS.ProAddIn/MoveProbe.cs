// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: written from the Pro SDK reference without Pro to compile in. A diagnostic for the test build: it reads and logs, and is shown only while the move gate is on.
using System.Globalization;
using System.Reflection;
using System.Text;
using ArcGIS.Core.Data;
using ArcGIS.Core.Geometry;
using ArcGIS.Desktop.Core.Geoprocessing;
using ArcGIS.Desktop.Framework.Threading.Tasks;
using ArcGIS.Desktop.Mapping;
using GratisGIS.Client.Move;

namespace GratisGIS.ProAddIn;

/// <summary>
/// Settles, on a made-up layer, the questions the check of a copy depends on: what the exported class's coordinate grid is (its spatial reference
/// settings), which datum transformations Pro offers for this source, whether the export's "geographic transformations" setting takes the names Pro
/// lists, and how far the exported vertices are from the source's own vertices projected with the same transformation. It exports at most 25 rows
/// of the layer into a temporary file geodatabase, reads, and writes a plain text log. It changes nothing in the source and keeps no secret.
/// </summary>
internal static class MoveProbe
{
    private const int Rows = 25;

    public static async Task RunAsync(LayerRow row)
    {
        if (!MoveSwitch.Gate.IsOn) return;
        var layer = row.Layer;
        var log = new StringBuilder();
        void L(string s) => log.AppendLine(s);
        var work = Path.Combine(Path.GetTempPath(), "gratisgis-move-probe-" + Guid.NewGuid().ToString("N"));
        try
        {
            Directory.CreateDirectory(work);
            var src = await QueuedTask.Run(() =>
            {
                using var fc = layer.GetFeatureClass();
                using var def = fc.GetDefinition();
                var sr = def.GetSpatialReference();
                return (Oid: def.GetObjectIDField(), Gid: def.HasGlobalID() ? def.GetGlobalIDField() : "", Shape: def.GetShapeType().ToString(), Sr: sr, SrText: Dump(sr),
                        Options: MoveCheckReader.ReadDatumOptions(sr, fc));
            });
            L($"Layer {layer.Name}: shape type {src.Shape}, object id {src.Oid}, global id {(src.Gid.Length == 0 ? "(none)" : src.Gid)}");
            L("Source spatial reference: " + src.SrText);
            L($"Transformations Pro offers ({src.Options.Count}):");
            foreach (var o in src.Options) L($"  {o.Identity} | {o.Name}");

            // Variant 0 is what the export does today (no transformation named). Then up to three of Pro's own names.
            var variants = new List<(string Label, string? Name, string? Id)> { ("default (none named)", null, null) };
            foreach (var o in src.Options.Take(3))
                if (StepEnvName(o.Name) is { Length: > 0 } n) variants.Add(($"named {n}", n, o.Identity));
            var index = 0; _firstExport = null;
            foreach (var v in variants)
            {
                index++;
                L("");
                L($"--- Variant {index}: {v.Label}");
                try { await RunVariantAsync(layer, work, index, v.Name, v.Id, src.Oid, src.Gid, src.Sr, L); }
                catch (Exception ex) { L("Variant failed: " + ex.Message); }
            }
        }
        catch (Exception ex) { L("The probe failed: " + ex.Message); }
        finally { try { Directory.Delete(work, true); } catch (Exception) { } }

        var text = log.ToString();
        try
        {
            var dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "GratisGIS", "ArcGISPro");
            Directory.CreateDirectory(dir);
            File.WriteAllText(Path.Combine(dir, "move-probe.log"), text);
        }
        catch (Exception) { }
        GgUi.Tell("Export probe finished", "The result is in the details and in move-probe.log under GratisGIS in your local app data folder.", text);
    }

    /// <summary>"NAD_1983_To_WGS_1984_5 (1515)" becomes "NAD_1983_To_WGS_1984_5", the name the tool setting takes.</summary>
    internal static string? StepEnvName(string? stepName)
    {
        if (string.IsNullOrWhiteSpace(stepName)) return null;
        var i = stepName.IndexOf(" (", StringComparison.Ordinal);
        return (i > 0 ? stepName[..i] : stepName).Trim();
    }

    // The first variant's exported vertices by global id, so every later variant can be compared with it directly.
    private static Dictionary<string, List<(double X, double Y)>>? _firstExport;

    private static async Task RunVariantAsync(FeatureLayer layer, string work, int n, string? stepName, string? id, string oid, string gid, SpatialReference? srcSr, Action<string> L)
    {
        var folder = Path.Combine(work, "v" + n);
        Directory.CreateDirectory(folder);
        var make = await Geoprocessing.ExecuteToolAsync("management.CreateFileGDB", Geoprocessing.MakeValueArray(folder, "p.gdb"), null, null, null, GPExecuteToolFlags.None);
        if (make.IsFailed) { L("CreateFileGDB failed: " + string.Join(" ", make.Messages.Select(m => m.Text))); return; }
        var gdbPath = Path.Combine(folder, "p.gdb");
        var target = Path.Combine(gdbPath, "probe");
        var env = stepName is null
            ? Geoprocessing.MakeEnvironmentArray(outputCoordinateSystem: SpatialReferences.WGS84, preserveGlobalIds: true)
            : Geoprocessing.MakeEnvironmentArray(outputCoordinateSystem: SpatialReferences.WGS84, preserveGlobalIds: true, geographicTransformations: stepName);
        var args = Geoprocessing.MakeValueArray(layer, target, $"{oid} <= {Rows}");
        var run = await Geoprocessing.ExecuteToolAsync("conversion.ExportFeatures", args, env, null, null, GPExecuteToolFlags.None);
        L("Export: " + (run.IsFailed ? "FAILED: " : "ok. ") + string.Join(" ", run.Messages.Select(m => m.Text)).Replace("\n", " "));
        if (run.IsFailed) return;

        await QueuedTask.Run(() =>
        {
            using var gdb = new Geodatabase(new FileGeodatabaseConnectionPath(new Uri(gdbPath)));
            using var exported = gdb.OpenDataset<FeatureClass>("probe");
            using var edef = exported.GetDefinition();
            L("Exported spatial reference: " + Dump(edef.GetSpatialReference()));
            L($"Exported rows: {exported.GetCount()}");
            var egid = edef.HasGlobalID() ? edef.GetGlobalIDField() : gid;
            L($"Exported class keeps a global id field: {edef.HasGlobalID()} ({egid})");

            // Exported shapes by global id.
            var exp = new Dictionary<string, Geometry>(StringComparer.Ordinal);
            using (var c = exported.Search(null, false))
                while (c.MoveNext()) { using var r = c.Current; if (r is Feature f && f.GetShape() is { } s) exp[Key(r[egid])] = s; }

            // Compare this export with the first one, vertex by vertex: this shows whether a named transformation changed the export at all.
            var mine = new Dictionary<string, List<(double X, double Y)>>(StringComparer.Ordinal);
            foreach (var kv in exp) if (Points(kv.Value) is { } pts) mine[kv.Key] = pts;
            if (n == 1 || _firstExport is null) _firstExport = mine;
            else
            {
                double dx = 0, dy = 0, lat0 = 0; int same = 0, diff = 0;
                foreach (var kv in mine)
                {
                    if (!_firstExport.TryGetValue(kv.Key, out var f0) || f0.Count != kv.Value.Count) { diff++; continue; }
                    for (var i = 0; i < f0.Count; i++) { dx = Math.Max(dx, Math.Abs(f0[i].X - kv.Value[i].X)); dy = Math.Max(dy, Math.Abs(f0[i].Y - kv.Value[i].Y)); lat0 = f0[i].Y; }
                    same++;
                }
                L($"This export against the first export ({same} rows matched by global id, {diff} could not be): largest difference x {dx.ToString("R", CultureInfo.InvariantCulture)} degrees, y {dy.ToString("R", CultureInfo.InvariantCulture)} degrees (about {Math.Max(dx * Math.Cos(lat0 * Math.PI / 180), dy) * 111_320:0.######} m).");
            }

            ProjectionTransformation? tr = null;
            if (id is not null && srcSr is not null)
            {
                foreach (var t in ProjectionTransformation.FindTransformations(srcSr, SpatialReferences.WGS84, null, -1, false))
                    if (ProShapeReader.Identify(t) == id) { tr = t; break; }
                L(tr is null ? "Could not find Pro's own transformation object for this name to project the source with." : "Source projected with Pro's transformation " + id);
            }
            else if (srcSr is not null && srcSr.Wkid != 4326)
            {
                // No name given: ask Pro for the transformation it would pick itself, and project with that one, so the two sides are compared like with like.
                try
                {
                    tr = ProjectionTransformation.Create(srcSr, SpatialReferences.WGS84);
                    L("Source projected with the transformation Pro picks for this source: " + ProShapeReader.Identify(tr));
                }
                catch (Exception e) { L("Could not ask Pro which transformation it picks (" + e.Message + "); the source is projected with GeometryEngine.Project, which may pick another."); }
            }
            else L("The source is already in WGS84: no transformation is involved.");

            using var layerFc = layer.GetFeatureClass();
            double maxX = 0, maxY = 0, lat = 0; int compared = 0, skipped = 0, vertices = 0;
            if (exp.Count == 0) L($"The export holds no rows with a shape for \"{oid} <= {Rows}\". On a database whose object ids start higher, nothing is selected: use a layer whose ids start low.");
            using var cur = layerFc.Search(new QueryFilter { WhereClause = $"{oid} <= {Rows}" }, false);
            while (cur.MoveNext())
            {
                using var r = cur.Current;
                if (r is not Feature f || f.GetShape() is not { } shape || gid.Length == 0) { skipped++; continue; }
                if (!exp.TryGetValue(Key(r[gid]), out var other)) { skipped++; continue; }
                Geometry? p;
                try { p = tr is not null ? GeometryEngine.Instance.ProjectEx(shape, tr) : GeometryEngine.Instance.Project(shape, SpatialReferences.WGS84); }
                catch (Exception) { skipped++; continue; }
                var a = Points(p); var b = Points(other);
                if (a is null || b is null || a.Count != b.Count) { skipped++; continue; }
                for (var i = 0; i < a.Count; i++)
                {
                    maxX = Math.Max(maxX, Math.Abs(a[i].X - b[i].X)); maxY = Math.Max(maxY, Math.Abs(a[i].Y - b[i].Y)); lat = b[i].Y; vertices++;
                }
                compared++;
            }
            L($"Compared {compared} rows ({vertices} vertices), skipped {skipped}. Largest difference: x {maxX.ToString("R", CultureInfo.InvariantCulture)} degrees, y {maxY.ToString("R", CultureInfo.InvariantCulture)} degrees (about {Math.Max(maxX * Math.Cos(lat * Math.PI / 180), maxY) * 111_320:0.######} m, using the latitude of the last vertex).");
        });
    }

    private static string Key(object? v) => (v?.ToString() ?? "").Trim().Trim('{', '}').ToLowerInvariant();

    private static List<(double X, double Y)>? Points(Geometry? g)
    {
        switch (g)
        {
            case MapPoint mp: return new() { (mp.X, mp.Y) };
            case Multipart m: return m.Points.Select(p => (p.X, p.Y)).ToList();
            case Multipoint mm: return mm.Points.Select(p => (p.X, p.Y)).ToList();
            default: return null;
        }
    }

    /// <summary>Every simple public property of an object as name=value, so the settings that hold the coordinate grid are written down whatever they are called.</summary>
    private static string Dump(object? o)
    {
        if (o is null) return "(none)";
        var sb = new StringBuilder();
        foreach (var p in o.GetType().GetProperties(BindingFlags.Public | BindingFlags.Instance))
        {
            if (p.GetIndexParameters().Length > 0) continue;
            try
            {
                var v = p.GetValue(o);
                if (v is null || v is string || v.GetType().IsPrimitive || v is Enum || v is decimal)
                    sb.Append(p.Name).Append('=').Append(Convert.ToString(v, CultureInfo.InvariantCulture)).Append("; ");
            }
            catch (Exception) { }
        }
        return sb.ToString();
    }
}
