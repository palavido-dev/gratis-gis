// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>
/// What the add-in read from a feature class before a move. Plain data with no Esri types, so the rules in
/// <see cref="MoveCheck"/> are tested here. Reading is read-only: opening the feature class, its attachment
/// table and its schema. Nothing is written, locked or compacted.
/// </summary>
public enum FieldKind
{
    Text, SmallInteger, Integer, BigInteger, Single, Double, Decimal,
    Date, DateOnly, TimeOnly, TimestampOffset, Guid, ObjectId, GlobalId, Blob, Raster, Xml, Other,
}

/// <param name="Name">The source field name.</param>
/// <param name="Length">Declared length of a text field.</param>
/// <param name="Scale">Decimal places of a decimal field.</param>
/// <param name="Precision">Digits of a decimal field.</param>
/// <param name="Domain">Name of the coded value or range domain on the field, if any.</param>
/// <param name="FixedWidth">A fixed width character column (SQL Server char, nchar), which comes back padded.</param>
/// <param name="TimeZoneKnown">For date fields: the layer or field names the zone its values are in.</param>
/// <param name="OverLongText">Rows whose text is longer than the portal field allows (read from the data).</param>
/// <param name="BigNumbers">Rows whose number is above 2^53 or below -2^53 (read from the data).</param>
/// <param name="NotANumber">Rows whose double is NaN or infinite (read from the data).</param>
/// <param name="EmptyText">Rows holding an empty string, counted apart from null.</param>
/// <param name="OutsideDomain">Rows whose value is not in the field's domain.</param>
public sealed record FieldFacts(
    string Name, FieldKind Kind, int? Length = null, int? Precision = null, int? Scale = null, string? Domain = null,
    bool FixedWidth = false, bool TimeZoneKnown = true, long OverLongText = 0, long BigNumbers = 0, long NotANumber = 0,
    long EmptyText = 0, long OutsideDomain = 0);

public enum DomainKind { Coded, Range }

/// <param name="UsedByFields">How many fields in this layer use the domain.</param>
/// <param name="PortalList">What the portal already holds under this name: null for nothing, otherwise how it compares.</param>
public sealed record DomainFacts(string Name, DomainKind Kind, int ValueCount, int UsedByFields, PortalListMatch? PortalList = null);

public sealed record PortalListMatch(string ItemId, string Title, bool SameValues, IReadOnlyList<string> OnlyInSource, IReadOnlyList<string> OnlyOnPortal);

/// <param name="Oversize">Files above the portal's per file limit, with their size.</param>
/// <param name="ZeroByte">Attachments of zero bytes.</param>
/// <param name="SameNameOnOneFeature">Features that hold two files of the same name.</param>
public sealed record AttachmentFacts(long Count, long TotalBytes, IReadOnlyList<(string Name, long Bytes)> Oversize, long ZeroByte = 0, long SameNameOnOneFeature = 0);

public enum VersioningKind { None, Traditional, Branch }

/// <param name="DefaultReadable">The add-in can open the Default version.</param>
public sealed record VersionFacts(VersioningKind Kind, bool DefaultReadable, IReadOnlyList<VersionInfo> Others);

public sealed record VersionInfo(string Name, string Owner, DateTime? Modified);

public enum Cardinality { OneToOne, OneToMany, ManyToMany }

/// <param name="Role">Whether this layer is the origin (parent) or the destination (child) of the class.</param>
/// <param name="OtherDatastore">The other table lives in a different geodatabase.</param>
public sealed record RelationshipFacts(string Name, string OtherTable, bool ThisIsParent, Cardinality Cardinality, bool Attributed = false, bool OtherDatastore = false);

public enum MoveState { Copying, Copied, Verified, Switched, SwitchedBack }

public sealed record ExistingCopy(string ItemId, string Title, string MovedBy, DateTime MovedOn, MoveState State);

/// <param name="FreeDiskBytes">Space on the drive the export will be written to.</param>
/// <param name="EstimatedExportBytes">The zipped geodatabase size, estimated.</param>
/// <param name="QuotaRemainingBytes">The organization's storage left, or null when the portal has no limit.</param>
/// <param name="UploadLimitBytes">The largest single upload the portal takes, or null when unknown.</param>
public sealed record EnvironmentFacts(long FreeDiskBytes, long EstimatedExportBytes, long? QuotaRemainingBytes, long? UploadLimitBytes);

public sealed record LayerFacts
{
    public required string Name { get; init; }
    public long FeatureCount { get; init; }
    public IReadOnlyList<FieldFacts> Fields { get; init; } = Array.Empty<FieldFacts>();
    public IReadOnlyList<DomainFacts> Domains { get; init; } = Array.Empty<DomainFacts>();
    public bool HasGeometry { get; init; } = true;
    public bool HasZ { get; init; }
    public bool HasM { get; init; }
    public bool HasCurves { get; init; }
    public int? SourceWkid { get; init; }
    /// <summary>The named transformation Pro will use to reach WGS 84, or null when the system already is WGS 84 or none is set.</summary>
    public string? Transformation { get; init; }
    public AttachmentFacts? Attachments { get; init; }
    public VersionFacts Versioning { get; init; } = new(VersioningKind.None, true, Array.Empty<VersionInfo>());
    public IReadOnlyList<RelationshipFacts> Relationships { get; init; } = Array.Empty<RelationshipFacts>();
    public bool InTopology { get; init; }
    public bool InNetwork { get; init; }
    public bool IsArchiveClass { get; init; }
    public IReadOnlyList<string> SubtypeFields { get; init; } = Array.Empty<string>();
    public IReadOnlyList<ExistingCopy> ExistingCopies { get; init; } = Array.Empty<ExistingCopy>();
    public EnvironmentFacts? Environment { get; init; }
    /// <summary>The person's right to create org-wide pick lists, when the portal says. Null: not known.</summary>
    public bool? MayCreatePickLists { get; init; }
}
