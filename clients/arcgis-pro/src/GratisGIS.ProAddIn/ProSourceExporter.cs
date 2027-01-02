// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: written from the Pro SDK reference without Pro to compile in. Nothing calls it until the move is switched on (MoveGate).
using System.Globalization;
using ArcGIS.Core.Data;
using ArcGIS.Core.Geometry;
using ArcGIS.Desktop.Core.Geoprocessing;
using ArcGIS.Desktop.Framework.Threading.Tasks;
using ArcGIS.Desktop.Mapping;
using GratisGIS.Client.Move;

namespace GratisGIS.ProAddIn;

/// <summary>
/// Reads a Pro layer for the move's export. It only reads the source: the count is the feature class's own count, the export is
/// Pro's Export Features tool writing a new file geodatabase in the temporary folder, and the source is never opened for writing.
/// The rules (order, room, counts that must agree) are in <see cref="SourceExport"/> and are tested without Pro.
/// </summary>
internal sealed class ProSourceExporter : ISourceExporter
{
    private readonly FeatureLayer _layer;
    private readonly bool _schemaOnly;
    private readonly string? _step;
    /// <param name="step">The datum step the person chose, by the name Pro gave it (for example "NAD_1983_To_WGS_1984_5 (1515)"), or null to let Pro pick as it does today.</param>
    /// <param name="schemaOnly">Export the layer's fields, domains and shape type with no rows (an expression no row meets), to make the empty portal layer from.</param>
    public ProSourceExporter(FeatureLayer layer, bool schemaOnly = false, string? step = null) { _layer = layer; _schemaOnly = schemaOnly; _step = step; }

    /// <summary>
    /// The one name in a step's identity (the text Pro's transformation is identified by, a JSON object with a list of named transformations).
    /// A step of several parts, or an identity that cannot be read, is refused: how the tool takes several names has not been tried, and a guess could export with another step.
    /// </summary>
    internal static string? SingleStepName(string identity)
    {
        // The identity reads "2283 to 4326, {json of the step}", or "no datum step, 2283 to 4326" when Pro used none.
        if (ShapeTransformation.IsNoStep(identity)) return null;
        var brace = identity.IndexOf('{');
        if (brace < 0) throw new SourceExportException("The datum step you chose could not be read. Nothing was exported. Choose it again.");
        try
        {
            using var doc = System.Text.Json.JsonDocument.Parse(identity[brace..]);
            var names = doc.RootElement.GetProperty("geoTransforms").EnumerateArray()
                .Select(e => e.TryGetProperty("name", out var n) ? n.GetString() : null).ToList();
            if (names.Count == 1 && !string.IsNullOrWhiteSpace(names[0])) return names[0]!;
            throw new SourceExportException($"The datum step you chose has {names.Count} parts, and the copy cannot name a step like that to Pro yet. Nothing was exported. Choose a single step, or leave it to Pro.");
        }
        catch (System.Text.Json.JsonException) { throw new SourceExportException("The datum step you chose could not be read. Nothing was exported. Choose it again."); }
        catch (KeyNotFoundException) { throw new SourceExportException("The datum step you chose could not be read. Nothing was exported. Choose it again."); }
        catch (InvalidOperationException) { throw new SourceExportException("The datum step you chose could not be read. Nothing was exported. Choose it again."); }
    }

    /// <summary>The layer's schema with no rows, zipped, for <see cref="MoveTarget.CreateAsync"/>. Same checks and clean-up as the full export.</summary>
    public static async Task<SourceExportResult> RunSchemaAsync(FeatureLayer layer, CancellationToken ct) =>
        await SourceExport.RunAsync(new ProSourceExporter(layer, true), Path.GetTempPath(), ClassNameFor(layer.Name), 1_000_000, FreeBytes, null, ct).ConfigureAwait(false);

    /// <summary>The whole export for one layer: the estimate and free space come from the drive the export goes to (the temporary folder).</summary>
    public static async Task<SourceExportResult> RunAsync(FeatureLayer layer, IProgress<(double Fraction, string Message)>? progress, CancellationToken ct, string? step = null)
    {
        if (await QueuedTask.Run(() => (int)layer.GetSelection().GetCount()).ConfigureAwait(false) > 0)
            throw new SourceExportException($"\"{layer.Name}\" has features selected. The export takes every feature of the layer, so clear the selection first. Nothing was exported.");
        var estimate = await EstimateBytesAsync(layer).ConfigureAwait(false);
        var name = ClassNameFor(layer.Name);
        return await SourceExport.RunAsync(new ProSourceExporter(layer, false, step), Path.GetTempPath(), name, estimate, FreeBytes, progress, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Every field of the source as Pro defines it, for <see cref="TargetSchema"/>: alias, length, whether it may be empty, and its domain (a coded value list or a range;
    /// a subtype's own domains are not carried, which the Check already names). The shape length and area that Pro keeps by itself are marked to be left out.
    /// </summary>
    public static Task<IReadOnlyList<FieldDefinition>> ReadFieldDefinitionsAsync(FeatureLayer layer) =>
        QueuedTask.Run<IReadOnlyList<FieldDefinition>>(() =>
        {
            using var fc = layer.GetFeatureClass();
            using var def = fc.GetDefinition();
            string? Safe(Func<string> f) { try { return f(); } catch (Exception) { return null; } }
            var lengthField = Safe(def.GetLengthField);
            var areaField = Safe(def.GetAreaField);
            var list = new List<FieldDefinition>();
            foreach (var f in def.GetFields())
            {
                if (f.FieldType == FieldType.Geometry) continue;
                DomainDef? dom = null;
                string? notCarried = null;
                var numeric = f.FieldType is FieldType.SmallInteger or FieldType.Integer or FieldType.BigInteger or FieldType.Single or FieldType.Double;
                switch (f.GetDomain())
                {
                    case CodedValueDomain cv:
                        dom = new DomainDef(false, cv.GetCodedValuePairs().Select(p => (Convert.ToString(p.Key, CultureInfo.InvariantCulture) ?? "", p.Value)).ToList());
                        break;
                    case RangeDomain rd when !numeric:
                        notCarried = "The allowed range on this field is not carried, because it is not a number field.";
                        break;
                    case RangeDomain rd:
                        dom = new DomainDef(true, Array.Empty<(string, string)>(), Convert.ToDouble(rd.GetMinValue(), CultureInfo.InvariantCulture), Convert.ToDouble(rd.GetMaxValue(), CultureInfo.InvariantCulture));
                        break;
                }
                var drop = string.Equals(f.Name, lengthField, StringComparison.OrdinalIgnoreCase) || string.Equals(f.Name, areaField, StringComparison.OrdinalIgnoreCase);
                list.Add(new FieldDefinition(f.Name, f.AliasName, MoveCheckReader.Kind(f.FieldType), f.Length, f.Precision, f.Scale, f.IsNullable, dom, drop) { NotCarried = notCarried });
            }
            return list;
        });

    /// <summary>A rough size of the zipped export from the layer's own row count and fields (see <see cref="ExportEstimate"/>), read before anything is exported.</summary>
    public static Task<long?> EstimateBytesAsync(FeatureLayer layer) =>
        QueuedTask.Run(() =>
        {
            using var fc = layer.GetFeatureClass();
            using var def = fc.GetDefinition();
            var shape = def.GetShapeType();
            var facts = def.GetFields().Where(f => f.FieldType != FieldType.Geometry)
                .Select(f => new FieldFacts(f.Name, MoveCheckReader.Kind(f.FieldType), f.Length, f.Precision, f.Scale)).ToList();
            return (long?)ExportEstimate.Bytes(fc.GetCount(), facts, shape != GeometryType.Unknown, shape == GeometryType.Point);
        });

    private static long? FreeBytes(string folder)
    {
        var root = Path.GetPathRoot(Path.GetFullPath(folder));
        return string.IsNullOrEmpty(root) ? null : new DriveInfo(root).AvailableFreeSpace;
    }

    /// <summary>A name the geodatabase accepts: letters, digits and underscores, starting with a letter.</summary>
    internal static string ClassNameFor(string layerName)
    {
        var s = new string(layerName.Select(c => c < 128 && (char.IsLetterOrDigit(c) || c == '_') ? c : '_').ToArray()).Trim('_');
        if (s.Length == 0 || !char.IsLetter(s[0])) s = "L_" + s;
        return s.Length > 60 ? s[..60] : s;
    }

    /// <summary>
    /// A time, taken before anything is read. Pro's SDK gives no state id or edit date that holds for every source (an SDE layer may have no
    /// edit tracking), so the point is the time on this computer in UTC. It says when the copy began; a catch-up that needs the source's own
    /// marker is not built yet.
    /// </summary>
    public Task<string> ReadSourcePointAsync(CancellationToken ct) =>
        Task.FromResult("utc:" + DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture));

    public Task<long?> CountSourceAsync(CancellationToken ct) =>
        _schemaOnly ? Task.FromResult<long?>(0) : QueuedTask.Run(() => { using var fc = _layer.GetFeatureClass(); return (long?)fc.GetCount(); });

    public async Task ExportAsync(string gdbPath, string className, IProgress<(double Fraction, string Message)>? progress, CancellationToken ct)
    {
        var folder = Path.GetDirectoryName(gdbPath)!;
        var gdbName = Path.GetFileName(gdbPath);
        var make = await Geoprocessing.ExecuteToolAsync("management.CreateFileGDB", Geoprocessing.MakeValueArray(folder, gdbName), null, null, null, GPExecuteToolFlags.None).ConfigureAwait(false);
        if (make.IsFailed) throw new SourceExportException("Pro could not make the export's geodatabase: " + Messages(make));
        ct.ThrowIfCancellationRequested();

        // WGS84 at full precision, done by Pro itself. preserveGlobalIds keeps the source GlobalIDs: the move pairs rows by them. The selection is empty (checked before), the definition query is refused by the Check.
        var target = Path.Combine(gdbPath, className);
        // A step the person chose is named to the tool. A step made of several parts is refused: how the tool takes several names has not been tried, and a guess could export with another step.
        string? stepName = null;
        if (!string.IsNullOrWhiteSpace(_step)) stepName = SingleStepName(_step);
        var env = stepName is null
            ? Geoprocessing.MakeEnvironmentArray(outputCoordinateSystem: SpatialReferences.WGS84, preserveGlobalIds: true)
            : Geoprocessing.MakeEnvironmentArray(outputCoordinateSystem: SpatialReferences.WGS84, preserveGlobalIds: true, geographicTransformations: stepName);
        progress?.Report((0.1, "Pro is exporting the layer"));
        // A schema-only export uses an expression no row can meet, so Pro writes the fields and domains and no rows.
        var args = _schemaOnly ? Geoprocessing.MakeValueArray(_layer, target, "1=0") : Geoprocessing.MakeValueArray(_layer, target);
        var run = await Geoprocessing.ExecuteToolAsync("conversion.ExportFeatures", args, env, null, null, GPExecuteToolFlags.None).ConfigureAwait(false);
        if (run.IsFailed) throw new SourceExportException("Pro could not export the layer: " + Messages(run));
    }

    public Task<long?> CountExportedAsync(string gdbPath, string className, CancellationToken ct) =>
        QueuedTask.Run(() =>
        {
            using var gdb = new Geodatabase(new FileGeodatabaseConnectionPath(new Uri(gdbPath)));
            using var t = gdb.OpenDataset<Table>(className);
            return (long?)t.GetCount();
        });

    private static string Messages(IGPResult r) => string.Join(" ", r.Messages.Select(m => m.Text));
}
