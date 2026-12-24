// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: written from the Pro SDK reference without Pro to compile in.
using ArcGIS.Core.Data;
using ArcGIS.Core.Geometry;
using ArcGIS.Desktop.Framework.Threading.Tasks;
using ArcGIS.Desktop.Mapping;
using GratisGIS.Client.Move;

namespace GratisGIS.ProAddIn;

/// <summary>
/// Reads a feature class for the Check screen. Read only: it opens the feature class, its definition and a
/// search cursor, and writes, locks and compacts nothing. The rules that judge what it finds are in
/// <see cref="MoveCheck"/> and are tested without Pro.
/// </summary>
internal static class MoveCheckReader
{
    private const double MaxExactInteger = 9007199254740992d; // 2^53

    /// <summary>What this version of the Check does not read yet, so the screen says so instead of staying quiet.</summary>
    public static readonly string[] NotReadYet =
    {
        "Versioning, topology, network membership and archiving are not read yet. Check them in Pro before a move.",
        "Pick lists already on the portal are not compared yet, so a pick list may be listed as new when the portal already has it.",
        "Attachment sizes are not read yet, so files over the portal's limit are not found.",
        "Copies of this layer already on the portal are not looked up yet.",
        "Disk space and the organization's storage are not read yet.",
        "Text longer than the portal field allows is not checked yet.",
        "Whether a relationship carries attributes of its own is not read yet.",
    };

    public static Task<LayerFacts> ReadAsync(FeatureLayer layer, CancellationToken ct = default) =>
        QueuedTask.Run(() =>
        {
            using var fc = layer.GetFeatureClass();
            using var def = fc.GetDefinition();
            var fields = def.GetFields();
            var subtypeField = def.GetSubtypeField();
            var stats = fields.ToDictionary(f => f.Name, _ => new Counts(), StringComparer.OrdinalIgnoreCase);

            // One pass over the rows for the counts the rules need (big numbers, NaN, empty text, values outside a list).
            var domains = fields.ToDictionary(f => f.Name, f => f.GetDomain(), StringComparer.OrdinalIgnoreCase);
            var wanted = fields.Where(f => IsScanned(f.FieldType)).Select(f => f.Name).ToList();
            long rows = 0;
            if (wanted.Count > 0)
            {
                var filter = new QueryFilter { SubFields = string.Join(",", wanted) };
                using var cursor = fc.Search(filter, false);
                while (cursor.MoveNext())
                {
                    ct.ThrowIfCancellationRequested();
                    using var row = cursor.Current;
                    rows++;
                    foreach (var f in fields)
                    {
                        if (!IsScanned(f.FieldType)) continue;
                        Tally(stats[f.Name], f, row[f.Name], domains[f.Name]);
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
                    f.Name, Kind(f.FieldType), f.Length, f.Precision, f.Scale, domains[f.Name]?.GetName(),
                    BigNumbers: s.Big, NotANumber: s.NotANumber, EmptyText: s.Empty, OutsideDomain: s.OutsideDomain));
            }

            var domainFacts = new List<DomainFacts>();
            foreach (var group in fields.Where(f => domains[f.Name] is not null).GroupBy(f => domains[f.Name]!.GetName()))
            {
                var d = domains[group.First().Name]!;
                domainFacts.Add(new DomainFacts(
                    group.Key,
                    d is RangeDomain ? DomainKind.Range : DomainKind.Coded,
                    d is CodedValueDomain cv ? cv.GetCodedValuePairs().Count : 0,
                    group.Count()));
            }

            var sr = def.GetSpatialReference();
            return new LayerFacts
            {
                Name = layer.Name,
                FeatureCount = rows,
                Fields = fieldFacts,
                Domains = domainFacts,
                HasGeometry = def.GetShapeType() != GeometryType.Unknown,
                HasZ = def.HasZ(),
                HasM = def.HasM(),
                SourceWkid = sr is null ? null : (int)sr.Wkid,
                SubtypeFields = string.IsNullOrEmpty(subtypeField) ? Array.Empty<string>() : new[] { subtypeField },
                Relationships = ReadRelationships(fc),
                Attachments = ReadAttachments(fc),
            };
        });

    private static bool IsScanned(FieldType t) =>
        t is FieldType.String or FieldType.BigInteger or FieldType.Double or FieldType.Single or FieldType.SmallInteger or FieldType.Integer;

    private sealed class Counts { public long Big, NotANumber, Empty, OutsideDomain; }

    private static void Tally(Counts c, Field f, object? value, Domain? domain)
    {
        if (value is null || value is DBNull) return;
        switch (value)
        {
            case string s when s.Length == 0: c.Empty++; break;
            case long l when Math.Abs((double)l) > MaxExactInteger: c.Big++; break;
            case double d when double.IsNaN(d) || double.IsInfinity(d): c.NotANumber++; break;
            case float g when float.IsNaN(g) || float.IsInfinity(g): c.NotANumber++; break;
        }
        if (domain is CodedValueDomain coded && !coded.GetCodedValuePairs().ContainsKey(value)) c.OutsideDomain++;
    }

    private static FieldKind Kind(FieldType t) => t switch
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

    /// <summary>Relationship classes in the same geodatabase that name this feature class. Attachment relationships are left out.</summary>
    private static IReadOnlyList<RelationshipFacts> ReadRelationships(FeatureClass fc)
    {
        try
        {
            if (fc.GetDatastore() is not Geodatabase gdb) return Array.Empty<RelationshipFacts>();
            var mine = fc.GetName();
            var found = new List<RelationshipFacts>();
            foreach (var rel in gdb.GetDefinitions<RelationshipClassDefinition>())
            {
                var origin = rel.GetOriginClass();
                var dest = rel.GetDestinationClass();
                var isOrigin = string.Equals(origin, mine, StringComparison.OrdinalIgnoreCase);
                var isDest = string.Equals(dest, mine, StringComparison.OrdinalIgnoreCase);
                if (!isOrigin && !isDest) continue;
                if (rel.GetName().EndsWith("__ATTACHREL", StringComparison.OrdinalIgnoreCase)) continue;
                var cardinality = rel.GetCardinality() switch
                {
                    RelationshipCardinality.OneToOne => Cardinality.OneToOne,
                    RelationshipCardinality.ManyToMany => Cardinality.ManyToMany,
                    _ => Cardinality.OneToMany,
                };
                found.Add(new RelationshipFacts(rel.GetName(), isOrigin ? dest : origin, isOrigin, cardinality));
            }
            return found;
        }
        catch (Exception) { return Array.Empty<RelationshipFacts>(); }
    }

    /// <summary>How many attachments the feature class holds, from its attachment table (<c>NAME__ATTACH</c>). Sizes are not read yet.</summary>
    private static AttachmentFacts? ReadAttachments(FeatureClass fc)
    {
        try
        {
            if (fc.GetDatastore() is not Geodatabase gdb) return null;
            var name = fc.GetName() + "__ATTACH";
            if (!gdb.GetDefinitions<TableDefinition>().Any(d => string.Equals(d.GetName(), name, StringComparison.OrdinalIgnoreCase))) return null;
            using var table = gdb.OpenDataset<Table>(name);
            return new AttachmentFacts(table.GetCount(), 0, Array.Empty<(string, long)>());
        }
        catch (Exception) { return null; }
    }
}
