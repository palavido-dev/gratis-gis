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
/// <param name="TimeZoneKnown">For date fields: the layer or field names the zone its values are in. Null when it was not read, which is not the same as known.</param>
/// <param name="OverLongText">Rows whose text is longer than the portal field allows (read from the data). Null when it was not checked.</param>
/// <param name="BigNumbers">Rows whose number is above 2^53 or below -2^53 (read from the data).</param>
/// <param name="NotANumber">Rows whose double is NaN or infinite (read from the data).</param>
/// <param name="EmptyText">Rows holding an empty string, counted apart from null.</param>
/// <param name="OutsideDomain">Rows whose value is not in the field's domain.</param>
/// <param name="Identity">The text the report records, and the only identity of the step.</param>
/// <param name="Name">What the person reads, such as "NAD_1983_To_WGS_1984_5 (1515)", or null when Pro's names could not be read.</param>
public sealed record DatumStepFacts(string Identity, string? Name);

public sealed record FieldFacts(
    string Name, FieldKind Kind, int? Length = null, int? Precision = null, int? Scale = null, string? Domain = null,
    bool FixedWidth = false, bool? TimeZoneKnown = null, long? OverLongText = null, long BigNumbers = 0, long NotANumber = 0,
    long EmptyText = 0, long OutsideDomain = 0);

public enum DomainKind { Coded, Range }

/// <param name="UsedByFields">How many fields in this layer use the domain.</param>
/// <param name="PortalList">What the portal already holds under this name: null for nothing, otherwise how it compares.</param>
public sealed record DomainFacts(string Name, DomainKind Kind, int ValueCount, int UsedByFields, PortalListMatch? PortalList = null)
{
    /// <summary>The codes of a coded domain, as text. Null for a range domain or when not read.</summary>
    public IReadOnlyList<string>? Codes { get; init; }

    /// <summary>Why this one list was not compared with the portal's (it could not be read, there is more than one of that name, or one differs only in capital letters). Null when it was compared. The other lists are still checked.</summary>
    public string? NotComparedBecause { get; init; }
}

public sealed record PortalListMatch(string ItemId, string Title, bool SameValues, IReadOnlyList<string> OnlyInSource, IReadOnlyList<string> OnlyOnPortal);

/// <param name="TotalBytes">Null when the sizes were not read.</param>
/// <param name="Oversize">Files above the portal's per file limit, with their size. Null when the sizes were not read.</param>
/// <param name="ZeroByte">Attachments of zero bytes. Null when not read.</param>
/// <param name="SameNameOnOneFeature">Features that hold two files of the same name. Null when not read.</param>
/// <param name="LimitBytes">The limit <c>Oversize</c> was measured against (from the portal, see <see cref="AttachmentLimit"/>). Null means the default.</param>
public sealed record AttachmentFacts(long Count, long? TotalBytes, IReadOnlyList<(string Name, long Bytes)>? Oversize, long? ZeroByte = null, long? SameNameOnOneFeature = null, long? LimitBytes = null);

/// <summary>Something the reader tried to read and could not. It stops the move: "could not read" is never "none".</summary>
public sealed record ReadFailure(string What, string Message);

public enum VersioningKind { None, Traditional, Branch }

/// <param name="DefaultReadable">The add-in can open the Default version.</param>
public sealed record VersionFacts(VersioningKind Kind, bool DefaultReadable, IReadOnlyList<VersionInfo> Others);

public sealed record VersionInfo(string Name, string Owner, DateTime? Modified);

public enum Cardinality { OneToOne, OneToMany, ManyToMany }

/// <param name="Role">Whether this layer is the origin (parent) or the destination (child) of the class.</param>
/// <param name="OtherDatastore">The other table lives in a different geodatabase.</param>
public sealed record RelationshipFacts(string Name, string OtherTable, bool ThisIsParent, Cardinality Cardinality, bool Attributed = false, bool OtherDatastore = false);

public enum MoveState { Copying, Copied, Verified, Switched, SwitchedBack, Abandoned }

public sealed record ExistingCopy(string ItemId, string Title, string MovedBy, DateTime MovedOn, MoveState State)
{
    /// <summary>
    /// True for a layer the portal lists as published from this source, when nothing says it came from a full move. A plain publish is an upload of
    /// the shapes and values: it leaves out attachments, related tables, pick lists and exact field types. The check words it as "published", not "moved".
    /// </summary>
    public bool PlainPublish { get; init; }

    /// <summary>
    /// A layer on the portal that was published from this source. The portal's lookup lists only finished layers, so the state is Copied:
    /// the check then offers to use it rather than start a second one. It cannot tell a move from a plain publish, and says "moved" either way.
    /// </summary>
    public static ExistingCopy From(SourceMatch m) => new(m.Id, m.Title, m.Owner, m.CopiedAt == DateTimeOffset.MinValue ? default : m.CopiedAt.UtcDateTime, MoveState.Copied) { PlainPublish = true };

    /// <summary>The copies as the lookup found them, or the plain reason it could not be done.</summary>
    public static (IReadOnlyList<ExistingCopy>? Copies, string? Why) FromLookup(string? identity, bool signedIn, IReadOnlyList<SourceMatch>? matches)
    {
        if (!signedIn) return (null, "You are not signed in to a portal.");
        if (string.IsNullOrWhiteSpace(identity))
            return (null, "This layer's source cannot be named the same way for everyone (a local file geodatabase, a shapefile, a service, or a version other than default), so the portal cannot be asked about it.");
        if (matches is null) return (null, "The portal did not answer the question in time or answered in a way the add-in could not read.");
        return (matches.Select(From).ToList(), null);
    }
}

/// <summary>Free space where the export is written, and a rough estimate of the zipped export. Only the disk is read before a move starts.</summary>
public sealed record DiskFacts(long FreeBytes, long EstimatedExportBytes);

/// <param name="FreeDiskBytes">Space on the drive the export will be written to.</param>
/// <param name="EstimatedExportBytes">The zipped geodatabase size, estimated.</param>
/// <param name="QuotaRemainingBytes">The organization's storage left, or null when the portal has no limit.</param>
/// <param name="UploadLimitBytes">The largest single upload the portal takes, or null when unknown.</param>
public sealed record EnvironmentFacts(long FreeDiskBytes, long EstimatedExportBytes, long? QuotaRemainingBytes, long? UploadLimitBytes);

/// <summary>
/// Everything the reader learned. A fact that was not read is null (or left at its "not read" default), never a
/// value that looks like a pass: <see cref="MoveCheck"/> turns each unread fact into a "not checked" finding.
/// </summary>
public sealed record LayerFacts
{
    public required string Name { get; init; }
    public long FeatureCount { get; init; }
    public IReadOnlyList<FieldFacts> Fields { get; init; } = Array.Empty<FieldFacts>();
    public IReadOnlyList<DomainFacts> Domains { get; init; } = Array.Empty<DomainFacts>();
    public bool HasGeometry { get; init; } = true;
    /// <summary>True when the layer holds points. Null (unknown) is treated as lines or polygons, the safe side.</summary>
    public bool? IsPoints { get; init; }
    public bool HasZ { get; init; }
    public bool HasM { get; init; }
    /// <summary>Null: curves were not looked for.</summary>
    public bool? HasCurves { get; init; }
    public int? SourceWkid { get; init; }
    /// <summary>The WKID of the layer's geographic coordinate system (its datum), when it could be read. It lets the check decide whether "no datum step" is safe. Null: not read.</summary>
    public int? SourceGeographicWkid { get; init; }
    /// <summary>The named transformation Pro will use to reach WGS 84, or null when the system already is WGS 84 or none is set.</summary>
    public string? Transformation { get; init; }
    /// <summary>The datum steps Pro offers from the layer's coordinate system to WGS 84, best first, each as the text the report records. Empty: none were found or they were not read.</summary>
    public IReadOnlyList<DatumStepFacts> TransformationOptions { get; init; } = Array.Empty<DatumStepFacts>();
    /// <summary>Null: there are no attachments, or they were not looked for (see <see cref="AttachmentsRead"/>).</summary>
    public AttachmentFacts? Attachments { get; init; }
    /// <summary>True once the attachment table was looked for, so a null <see cref="Attachments"/> means none.</summary>
    public bool AttachmentsRead { get; init; }
    /// <summary>Null: versioning was not read.</summary>
    public VersionFacts? Versioning { get; init; }
    /// <summary>Null: relationships were not read.</summary>
    public IReadOnlyList<RelationshipFacts>? Relationships { get; init; }
    public bool? InTopology { get; init; }
    public bool? InNetwork { get; init; }
    public bool? IsArchiveClass { get; init; }
    public IReadOnlyList<string> SubtypeFields { get; init; } = Array.Empty<string>();
    /// <summary>Null: copies of this layer already on the portal were not looked up.</summary>
    public IReadOnlyList<ExistingCopy>? ExistingCopies { get; init; }
    /// <summary>What names this layer's source for the portal lookup (see <see cref="SourceKey"/>), or null when it cannot be named.</summary>
    public string? SourceIdentity { get; init; }
    /// <summary>Why copies were not looked up, in plain words, when <see cref="ExistingCopies"/> is null.</summary>
    public string? CopiesNotLookedUpBecause { get; init; }

    /// <summary>The source is a file on this computer (see <see cref="SourceKey.IsLocal"/>), so the portal cannot be asked about it. Not a failure: the person looks in the catalog. Set by the reader from the source itself, never guessed from a missing identity.</summary>
    public bool SourceIsLocal { get; init; }
    /// <summary>Null: disk space, storage and upload limits were not read.</summary>
    public EnvironmentFacts? Environment { get; init; }

    /// <summary>Free disk space against a rough estimate of the export, read before the move. Null when the drive could not be read.</summary>
    public DiskFacts? Disk { get; init; }
    /// <summary>True once each pick list was compared with the portal's.</summary>
    public bool PortalListsCompared { get; init; }

    /// <summary>Why the pick lists were not compared, for the person. Null when they were, or no reason is known.</summary>
    public string? PickListsNotComparedBecause { get; init; }
    /// <summary>The person's right to create org-wide pick lists, when the portal says. Null: not known.</summary>
    public bool? MayCreatePickLists { get; init; }
    /// <summary>The definition query the map applies to this layer (read from the layer itself, not from its saved definition). Empty or null means none, but only when <see cref="DefinitionQueryRead"/> is true.</summary>
    public string? DefinitionQuery { get; init; }
    /// <summary>True once the definition query was read from the layer. False is not "none": the map may show fewer rows than the copy would hold.</summary>
    public bool DefinitionQueryRead { get; init; }
    /// <summary>Things the reader tried to read and could not.</summary>
    public IReadOnlyList<ReadFailure> Failures { get; init; } = Array.Empty<ReadFailure>();
}
