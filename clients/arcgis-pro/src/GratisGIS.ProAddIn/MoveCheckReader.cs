// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: written from the Pro SDK reference without Pro to compile in.
using System.Globalization;
using ArcGIS.Core.CIM;
using ArcGIS.Core.Data;
using ArcGIS.Core.Geometry;
using ArcGIS.Desktop.Framework.Threading.Tasks;
using ArcGIS.Desktop.Mapping;
using GratisGIS.Client;
using GratisGIS.Client.Move;

namespace GratisGIS.ProAddIn;

/// <summary>
/// Reads a feature class for the Check screen. Read only: it opens the feature class, its definition and one search
/// cursor, and writes, locks and compacts nothing. The rules that judge what it finds are in <see cref="MoveCheck"/>
/// and are tested without Pro.
///
/// A fact the reader does not read is left unset, never filled with a value that looks like a pass: the rules turn
/// every unset fact into a "not checked" finding, so a layer is never shown as ready on what was not looked at.
/// A read that fails is recorded as a failure (a stop), never as "none".
/// </summary>
internal static class MoveCheckReader
{
    private const double MaxExactInteger = 9007199254740992d; // 2^53

    /// <summary>
    /// The scan reads every row with one cursor on one connection for as long as the table takes. It takes only short
    /// read locks and does not block people who edit, but it does keep a connection busy; a person can cancel at any time.
    /// </summary>
    public const string ConnectionNote =
        "The check reads every row of the layer with one database connection for as long as it takes. It takes only short read locks and does not block anyone who is editing, but it keeps that connection busy. You can cancel at any time.";

    /// <summary>Free space on the drive the export goes to (the temporary folder by default) and a rough estimate of the export. Null when the drive cannot be read.</summary>
    private static DiskFacts? ReadDisk(long rows, IReadOnlyList<FieldFacts> fields, GeometryType shape)
    {
        try
        {
            var root = Path.GetPathRoot(Path.GetTempPath());
            if (string.IsNullOrEmpty(root)) return null;
            var free = new DriveInfo(root).AvailableFreeSpace;
            var hasGeometry = shape != GeometryType.Unknown;
            return new DiskFacts(free, ExportEstimate.Bytes(rows, fields, hasGeometry, shape == GeometryType.Point));
        }
        catch (Exception) { return null; }
    }

    /// <summary>The factory, connection string and dataset of a layer's own data source (a plain class, or one inside a feature dataset), or null for anything else.</summary>
    internal static (string Factory, string Connection, string Dataset)? Source(CIMDataConnection? c) => c switch
    {
        CIMStandardDataConnection s => (s.WorkspaceFactory.ToString(), s.WorkspaceConnectionString, s.Dataset),
        CIMFeatureDatasetDataConnection f => (f.WorkspaceFactory.ToString(), f.WorkspaceConnectionString, f.Dataset),
        _ => null,
    };

    public static Task<LayerFacts> ReadAsync(FeatureLayer layer, CancelableProgressor progressor) =>
        QueuedTask.Run(() =>
        {
            // A join or a query layer gives a virtual class, not the feature class itself: say so instead of checking the wrong thing.
            // A class inside a feature dataset has its own connection type and is an ordinary class, so it is not turned away here.
            var connection = layer.GetDataConnection();
            var src = Source(connection);
            if (connection is CIMSqlQueryDataConnection or CIMRelQueryTableDataConnection)
                throw new InvalidOperationException($"\"{layer.Name}\" is a joined or query layer. Check the feature class itself, not a layer built on it.");
            if (src is null)
                throw new InvalidOperationException($"\"{layer.Name}\" has a kind of data source the add-in does not recognise, so it cannot tell what to check.");
            // The check reads the whole table on purpose: a move copies the feature class, not the filtered view. The query the map applies is read
            // from the layer itself (the saved layer definition does not hold it) and handed on, so a layer with a query is stopped, never missed.
            // Untested in Pro: see the Pro test list, item 9.
            var definitionQuery = layer.DefinitionQuery ?? "";

            var ct = progressor.CancellationToken;
            using var fc = layer.GetFeatureClass();
            using var def = fc.GetDefinition();
            var fields = def.GetFields();
            // A shapefile and some other tables do not support subtypes: they have none.
            IReadOnlyList<Subtype> subtypes;
            string? subtypeField;
            try { subtypes = def.GetSubtypes(); subtypeField = def.GetSubtypeField(); }
            catch (Exception ex) when (ex is NotSupportedException or ArcGIS.Core.Data.Exceptions.GeodatabaseException) { subtypes = Array.Empty<Subtype>(); subtypeField = null; }
            var failures = new List<ReadFailure>();

            // Each domain's code set is built once, not once per value. A subtype can have its own.
            var codeSets = new Dictionary<(string Field, int? Subtype), HashSet<string>>();
            var domainsSeen = new List<(string Name, Domain Domain, string Field)>();
            foreach (var f in fields)
            {
                AddDomain(f, null, f.GetDomain());
                foreach (var st in subtypes) AddDomain(f, st.GetCode(), f.GetDomain(st));
            }
            void AddDomain(Field f, int? code, Domain? d)
            {
                if (d is null) return;
                domainsSeen.Add((d.GetName(), d, f.Name));
                if (d is CodedValueDomain cv)
                    codeSets[(f.Name, code)] = cv.GetCodedValuePairs().Keys.Select(Key).ToHashSet(StringComparer.Ordinal);
            }

            var stats = fields.ToDictionary(f => f.Name, _ => new Counts(), StringComparer.OrdinalIgnoreCase);
            var scanned = fields.Where(f => IsScanned(f.FieldType)).Select(f => f.Name).ToList();
            // The length each text field is declared with. The copy keeps it (the design carries field lengths over), so a value longer than it
            // would be cut. A database holds no such value, so this is expected to count none; it is counted from the data, not assumed.
            var textLimit = fields.Where(f => f.FieldType == FieldType.String && f.Length > 0).ToDictionary(f => f.Name, f => f.Length, StringComparer.OrdinalIgnoreCase);
            var total = Math.Max(1, fc.GetCount());
            long rows = 0;
            progressor.Max = 100;
            progressor.Message = "Reading the rows";
            // Curves are looked for in the same pass, on the shapes of lines and polygons (points have none). One pass, no row limit.
            var shapeType = def.GetShapeType();
            var wantCurves = shapeType is not (GeometryType.Point or GeometryType.Multipoint or GeometryType.Unknown);
            var curvesFound = false;
            if (scanned.Count > 0 || wantCurves)
            {
                var sub = subtypeField is { Length: > 0 } && !scanned.Contains(subtypeField, StringComparer.OrdinalIgnoreCase)
                    ? scanned.Append(subtypeField) : scanned;
                if (wantCurves) sub = sub.Append(def.GetShapeField());
                using var cursor = fc.Search(new QueryFilter { SubFields = string.Join(",", sub) }, false);
                while (cursor.MoveNext())
                {
                    ct.ThrowIfCancellationRequested();
                    using var row = cursor.Current;
                    rows++;
                    if (wantCurves && !curvesFound && row is Feature feature && feature.GetShape() is Multipart { HasCurves: true }) curvesFound = true;
                    int? code = subtypeField is { Length: > 0 } && row[subtypeField] is { } sv and not DBNull ? Convert.ToInt32(sv, CultureInfo.InvariantCulture) : null;
                    foreach (var name in scanned)
                    {
                        var s = stats[name];
                        var value = row[name];
                        Tally(s, value, textLimit.GetValueOrDefault(name));
                        if (value is null or DBNull) continue;
                        // The row's subtype list when it has one, else the field's own.
                        if (codeSets.TryGetValue((name, code), out var set) || codeSets.TryGetValue((name, null), out set))
                            if (!set.Contains(Key(value))) s.OutsideDomain++;
                    }
                    if (rows % 5000 == 0)
                    {
                        progressor.Value = (uint)Math.Min(99, rows * 100 / total);
                        progressor.Message = $"Read {rows:N0} of {total:N0} rows";
                    }
                }
            }
            else rows = fc.GetCount();

            var fieldFacts = new List<FieldFacts>();
            foreach (var f in fields)
            {
                if (f.FieldType is FieldType.Geometry) continue;
                var s = stats[f.Name];
                fieldFacts.Add(new FieldFacts(
                    f.Name, Kind(f.FieldType), f.Length, f.Precision, f.Scale, f.GetDomain()?.GetName(),
                    BigNumbers: s.Big, NotANumber: s.NotANumber, EmptyText: s.Empty, OutsideDomain: s.OutsideDomain,
                    // Known only for a text field with a declared length, read from every row. No declared length: not checked.
                    OverLongText: f.FieldType == FieldType.String && f.Length > 0 ? s.OverLong : null));
            }

            var domainFacts = domainsSeen.GroupBy(d => d.Name).Select(g =>
            {
                var d = g.First().Domain;
                return new DomainFacts(g.Key, d is RangeDomain ? DomainKind.Range : DomainKind.Coded,
                    d is CodedValueDomain cv ? cv.GetCodedValuePairs().Count : 0, g.Select(x => x.Field).Distinct().Count())
                {
                    Codes = d is CodedValueDomain cvc ? cvc.GetCodedValuePairs().Keys.Select(Key).ToList() : null,
                };
            }).ToList();

            var (relationships, relFailure) = ReadRelationships(fc);
            if (relFailure is not null) failures.Add(relFailure);
            var (attachments, attachRead, attachFailure) = ReadAttachments(fc);
            if (attachFailure is not null) failures.Add(attachFailure);
            var membership = ReadMembership(fc);

            var sr = def.GetSpatialReference();
            return new LayerFacts
            {
                Name = layer.Name,
                DefinitionQuery = definitionQuery,
                DefinitionQueryRead = true,
                // A move copies the whole feature class, so the source is named by the class, whatever filter or hidden fields the layer has.
                SourceIdentity = src is { } srcId ? SourceKey.Identity(srcId.Factory, srcId.Connection, srcId.Dataset) : null,
                SourceIsLocal = src is { } srcLoc && SourceKey.IsLocal(srcLoc.Factory, srcLoc.Connection),
                FeatureCount = rows,
                Disk = ReadDisk(rows, fieldFacts, def.GetShapeType()),
                Fields = fieldFacts,
                Domains = domainFacts,
                HasGeometry = def.GetShapeType() != GeometryType.Unknown,
                // Single points only. A multipoint holds a Z and M for each vertex, which one field per feature cannot keep, so it takes the plain Z and M path.
                IsPoints = def.GetShapeType() == GeometryType.Point,
                HasZ = def.HasZ(),
                HasM = def.HasM(),
                SourceWkid = sr is null ? null : (int)sr.Wkid,
                SourceGeographicWkid = sr is null ? null : DatumRead.GeographicWkid(sr.Wkt),
                TransformationOptions = ReadDatumOptions(sr, fc),
                HasCurves = shapeType == GeometryType.Unknown ? null : (wantCurves ? curvesFound : false),
                SubtypeFields = string.IsNullOrEmpty(subtypeField) ? Array.Empty<string>() : new[] { subtypeField },
                Relationships = relationships,
                InTopology = membership.InTopology,
                InNetwork = membership.InNetwork,
                IsArchiveClass = membership.IsArchive,
                Versioning = membership.Versioning,
                Attachments = attachments,
                AttachmentsRead = attachRead,
                Failures = failures,
                // Left unset where it cannot be established, so each shows as "not checked": versioning of a versioned class, network membership of a class inside a feature dataset (the Pro SDK cannot read geometric networks, and a utility network is not read here),
                // time zones, the portal's pick lists, disk and storage. Copies already on the portal are looked up by the pane (it holds the sign-in).
            };
        }, progressor);

    private static string Key(object value) => Convert.ToString(value, CultureInfo.InvariantCulture) ?? "";

    private static bool IsScanned(FieldType t) =>
        t is FieldType.String or FieldType.BigInteger or FieldType.Double or FieldType.Single or FieldType.SmallInteger or FieldType.Integer or FieldType.OID;

    private sealed class Counts { public long Big, NotANumber, Empty, OutsideDomain, OverLong; }

    private static void Tally(Counts c, object? value, int textLimit)
    {
        switch (value)
        {
            case string s when s.Length == 0: c.Empty++; break;
            case string s when textLimit > 0 && s.Length > textLimit: c.OverLong++; break;
            case long l when Math.Abs((double)l) > MaxExactInteger: c.Big++; break;
            case double d when double.IsNaN(d) || double.IsInfinity(d): c.NotANumber++; break;
            case float g when float.IsNaN(g) || float.IsInfinity(g): c.NotANumber++; break;
        }
    }

    internal static FieldKind Kind(FieldType t) => t switch
    {
        FieldType.String => FieldKind.Text,
        FieldType.SmallInteger => FieldKind.SmallInteger,
        FieldType.Integer => FieldKind.Integer,
        FieldType.BigInteger => FieldKind.BigInteger,
        FieldType.Single => FieldKind.Single,
        FieldType.Double => FieldKind.Double,
        FieldType.Date => FieldKind.Date,
        FieldType.DateOnly => FieldKind.DateOnly,
        FieldType.TimeOnly => FieldKind.TimeOnly,
        FieldType.TimestampOffset => FieldKind.TimestampOffset,
        FieldType.GUID => FieldKind.Guid,
        FieldType.OID => FieldKind.ObjectId,
        FieldType.GlobalID => FieldKind.GlobalId,
        FieldType.Blob => FieldKind.Blob,
        FieldType.Raster => FieldKind.Raster,
        FieldType.XML => FieldKind.Xml,
        _ => FieldKind.Other,
    };

    /// <summary>
    /// The datum steps Pro finds from the layer's system to WGS 84 for where the layer's data is. The extent is the feature class's own, in the
    /// layer's system, because Pro reads it there: an extent in the map's system would rank steps for the wrong place. If the extent comes
    /// in another system it is projected first, and if that fails it is left out (Pro then ranks for the whole system). Any failure gives
    /// none, and the check then offers no picker.
    /// </summary>
    internal static IReadOnlyList<DatumStepFacts> ReadDatumOptions(SpatialReference? sr, FeatureClass fc)
    {
        try
        {
            if (sr is null || sr.Wkid == 0 || sr.Wkid == 4326) return Array.Empty<DatumStepFacts>();
            Envelope? extent = null;
            try
            {
                var raw = fc.GetExtent();
                switch (DatumExtent.For((int)sr.Wkid, raw?.SpatialReference is null ? null : (int)raw.SpatialReference.Wkid))
                {
                    case DatumExtentPlan.UseAsIs: extent = raw; break;
                    case DatumExtentPlan.ProjectFirst: extent = GeometryEngine.Instance.Project(raw, sr) as Envelope; break;
                }
                if (extent is not null && (extent.IsEmpty || double.IsNaN(extent.XMin))) extent = null;
                if (extent is not null)
                {
                    // A layer a few hundred feet wide (or a single point) gives Pro too little to rank on: ask about the area around it.
                    var perUnit = sr.Unit is LinearUnit lu ? lu.MetersPerUnit : 111_320.0 * (sr.Unit is AngularUnit au ? au.RadiansPerUnit * 180.0 / Math.PI : 1.0);
                    var min = perUnit > 0 ? DatumExtent.MinSpanMetres / perUnit : 0;
                    var w = DatumExtent.Widen(extent.XMin, extent.YMin, extent.XMax, extent.YMax, min);
                    extent = w is null ? null : EnvelopeBuilderEx.CreateEnvelope(w.Value.XMin, w.Value.YMin, w.Value.XMax, w.Value.YMax, sr);
                }
            }
            catch (Exception) { extent = null; }
            var found = ProjectionTransformation.FindTransformations(sr, SpatialReferences.WGS84, extent, -1, false);
            var seen = new HashSet<string>(StringComparer.Ordinal);
            var list = new List<DatumStepFacts>();
            foreach (var t in found)
            {
                var id = ProShapeReader.Identify(t);
                if (!string.IsNullOrWhiteSpace(id) && seen.Add(id)) list.Add(new DatumStepFacts(id, StepName(t)));
                if (list.Count >= 30) break;
            }
            return list;
        }
        catch (Exception) { return Array.Empty<DatumStepFacts>(); }
    }

    /// <summary>Pro's own names for the geographic steps, such as "NAD_1983_To_WGS_1984_5 (1515)". Null when they cannot be read.</summary>
    private static string? StepName(ProjectionTransformation t)
    {
        try
        {
            var steps = t.Transformation switch
            {
                CompositeGeographicTransformation c => c.Transformations.ToList(),
                GeographicTransformation g => new List<GeographicTransformation> { g },
                _ => new List<GeographicTransformation>(),
            };
            var names = steps.Where(g => !string.IsNullOrWhiteSpace(g.Name)).Select(g => $"{g.Name} ({g.Wkid})").ToList();
            return names.Count == 0 ? null : string.Join(" + ", names);
        }
        catch (Exception) { return null; }
    }

    /// <summary>
    /// Relationship classes in the same geodatabase that name this feature class, attachment relationships left out.
    /// Attributed (and so every many to many) classes are separate definitions in the SDK, so both lists are read and merged.
    /// Whether the attributed list really holds them is to be confirmed in Pro (see the click test).
    /// </summary>
    private static (IReadOnlyList<RelationshipFacts>? Found, ReadFailure? Failure) ReadRelationships(FeatureClass fc)
    {
        try
        {
            var store = fc.GetDatastore();
            try
            {
            if (store is not Geodatabase gdb) return (Array.Empty<RelationshipFacts>(), null);
            var mine = fc.GetName();
            var found = new Dictionary<string, RelationshipFacts>(StringComparer.OrdinalIgnoreCase);
            void Add(string name, string origin, string dest, RelationshipCardinality card, bool attributed)
            {
                var isOrigin = string.Equals(origin, mine, StringComparison.OrdinalIgnoreCase);
                var isDest = string.Equals(dest, mine, StringComparison.OrdinalIgnoreCase);
                if (!isOrigin && !isDest) return;
                if (name.EndsWith("__ATTACHREL", StringComparison.OrdinalIgnoreCase)) return;
                var c = card switch
                {
                    RelationshipCardinality.OneToOne => Cardinality.OneToOne,
                    RelationshipCardinality.ManyToMany => Cardinality.ManyToMany,
                    _ => Cardinality.OneToMany,
                };
                found[name] = new RelationshipFacts(name, isOrigin ? dest : origin, isOrigin, c, attributed);
            }
            foreach (var rel in gdb.GetDefinitions<RelationshipClassDefinition>())
            {
                try { Add(rel.GetName(), rel.GetOriginClass(), rel.GetDestinationClass(), rel.GetCardinality(), false); }
                finally { Release(rel); }
            }
            foreach (var rel in gdb.GetDefinitions<AttributedRelationshipClassDefinition>())
            {
                try { Add(rel.GetName(), rel.GetOriginClass(), rel.GetDestinationClass(), rel.GetCardinality(), true); }
                finally { Release(rel); }
            }
            return (found.Values.ToList(), null);
            }
            finally { Release(store); }
        }
        catch (Exception ex) { return (null, new ReadFailure("Relationships", ex.Message)); }
    }

    /// <summary>
    /// Topology, network, archiving and versioning for one class, only as far as they can be established (see <see cref="ClassMembership"/>).
    /// A shapefile (a file system datastore) has none. For a geodatabase: archiving from <c>Table.IsArchiveEnabled</c>, versioning from
    /// <c>Dataset.GetRegistrationType</c> (only "not versioned" is taken as an answer), and whether the class sits in a feature dataset
    /// (via <c>FeatureClass.GetFeatureDataset</c>, null outside any), because topologies and networks live in feature datasets.
    /// </summary>
    private static Membership ReadMembership(FeatureClass fc)
    {
        object? store = null;
        try
        {
            store = fc.GetDatastore();
            if (store is FileSystemDatastore) return ClassMembership.Decide(SourceStore.Shapefile, null, null, null, RegistrationKind.Unknown);
            if (store is not Geodatabase gdb) return ClassMembership.Decide(SourceStore.Other, null, null, null, RegistrationKind.Unknown);

            // A feature service layer also opens as a Geodatabase, but a service has no feature datasets to look in, and utility networks and topologies are published through services: nothing is established for it.
            if (gdb.GetConnector() is ServiceConnectionProperties) return ClassMembership.Decide(SourceStore.Service, null, null, null, RegistrationKind.Unknown);
            bool? inDataset = ReadInFeatureDataset(fc);
            bool? topology = inDataset == false ? null : ReadInTopology(fc);
            bool? archive = null;
            try { archive = fc.IsArchiveEnabled(); } catch (Exception) { /* not read */ }
            var registration = RegistrationKind.Unknown;
            try { registration = fc.GetRegistrationType() == RegistrationType.Nonversioned ? RegistrationKind.Nonversioned : RegistrationKind.Versioned; } catch (Exception) { /* not read */ }
            return ClassMembership.Decide(SourceStore.Geodatabase, inDataset, topology, archive, registration);
        }
        catch (Exception) { return ClassMembership.Decide(SourceStore.Other, null, null, null, RegistrationKind.Unknown); }
        finally { Release(store); }
    }

    /// <summary>True when the class sits in a feature dataset, false when it sits outside every one (GetFeatureDataset returns null), null when it cannot be told.</summary>
    private static bool? ReadInFeatureDataset(FeatureClass fc)
    {
        try
        {
            var fds = fc.GetFeatureDataset();
            Release(fds);
            return fds != null;
        }
        catch (Exception) { return null; }
    }

    /// <summary>
    /// True when a topology in the geodatabase lists this feature class, false when none does, null when it cannot be read.
    /// A topology breaks if the class is copied out on its own, so the answer is never guessed.
    /// </summary>
    private static bool? ReadInTopology(FeatureClass fc)
    {
        object? store = null;
        try
        {
            store = fc.GetDatastore();
            if (store is not Geodatabase gdb) return null;
            var mine = fc.GetName();
            var defs = gdb.GetDefinitions<ArcGIS.Core.Data.Topology.TopologyDefinition>();
            try { return defs.Any(d => ClassNames.Lists(d.GetFeatureClassNames(), mine)); }
            finally { foreach (var d in defs) Release(d); }
        }
        catch (Exception) { return null; }
        finally { Release(store); }
    }

    /// <summary>How many attachments the feature class holds, from its attachment table (<c>NAME__ATTACH</c>). Sizes are not read yet.</summary>
    internal static (AttachmentFacts? Facts, bool Read, ReadFailure? Failure) ReadAttachments(FeatureClass fc)
    {
        try
        {
            var store = fc.GetDatastore();
            try
            {
                if (store is not Geodatabase gdb) return (null, true, null);
                var name = fc.GetName() + "__ATTACH";
                var defs = gdb.GetDefinitions<TableDefinition>();
                bool has;
                try { has = defs.Any(d => string.Equals(d.GetName(), name, StringComparison.OrdinalIgnoreCase)); }
                finally { foreach (var d in defs) Release(d); }
                if (!has) return (null, true, null);
                using var table = gdb.OpenDataset<Table>(name);
                return (new AttachmentFacts(table.GetCount(), null, null), true, null);
            }
            finally { Release(store); }
        }
        catch (Exception ex) { return (null, false, new ReadFailure("Attachments", ex.Message)); }
    }

    /// <summary>Hands a Pro object back (a datastore, a definition) as soon as it has been read, so a long check does not leave connections open. Never throws.</summary>
    private static void Release(object? o)
    {
        try { (o as IDisposable)?.Dispose(); } catch (Exception) { /* already gone */ }
    }
}
