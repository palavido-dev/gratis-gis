// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Globalization;

namespace GratisGIS.Client.Move;

public enum Severity
{
    /// <summary>The add-in cannot carry something in this layer. Nothing is copied until it is dealt with.</summary>
    Stop,
    /// <summary>The move can go ahead, and the person should know. A warning is accepted by name before the copy.</summary>
    Warning,
    /// <summary>Nothing to decide. Said so the person sees what comes across.</summary>
    Info,
}

/// <param name="Code">Stable id, so the screen, the saved report and the tests refer to the same thing.</param>
/// <param name="Fix">What the person can do about it, in a sentence. Null for Info.</param>
public sealed record Finding(string Code, Severity Severity, string Title, string Detail, string? Fix = null);

/// <summary>
/// What a read-only check of a feature class says about a move. A layer that cannot be carried whole is refused
/// before anything is copied, with the reason: never a partial move that loses something.
/// </summary>
public sealed class CheckResult
{
    public required string Layer { get; init; }
    public IReadOnlyList<Finding> Findings { get; init; } = Array.Empty<Finding>();
    public IEnumerable<Finding> Stops => Findings.Where(f => f.Severity == Severity.Stop);
    public IEnumerable<Finding> Warnings => Findings.Where(f => f.Severity == Severity.Warning);
    public IEnumerable<Finding> Infos => Findings.Where(f => f.Severity == Severity.Info);
    /// <summary>True when nothing stops the copy. Warnings still have to be accepted one by one.</summary>
    public bool CanCopy => !Stops.Any();
    /// <summary>The title of the screen: "Check Parcels before moving".</summary>
    public string Heading => $"Check {Layer} before moving";
    public string ButtonText => CanCopy ? "Copy to GratisGIS" : "Cannot copy yet";
}

public static class MoveCheck
{
    /// <summary>The ids the portal adds to a layer, which a source field of the same name would collide with.</summary>
    internal static readonly string[] PortalFieldNames =
        { "gps_accuracy_m", "gps_below_requirement", "submitted_by", "submitted_at", "__proto__", "constructor", "prototype" };

    public static CheckResult Evaluate(LayerFacts f)
    {
        var list = new List<Finding>();
        Add(list, f);
        return new CheckResult { Layer = f.Name, Findings = list };
    }

    private static string N(long n) => n.ToString("N0", CultureInfo.InvariantCulture);
    private static string Size(long bytes)
    {
        double b = bytes;
        string[] u = { "bytes", "KB", "MB", "GB", "TB" };
        var i = 0;
        while (b >= 1024 && i < u.Length - 1) { b /= 1024; i++; }
        return i == 0 ? $"{N(bytes)} bytes" : $"{b.ToString(b >= 10 ? "0" : "0.0", CultureInfo.InvariantCulture)} {u[i]}";
    }
    private static string Plural(long n, string one, string many) => $"{N(n)} {(n == 1 ? one : many)}";

    private static void Add(List<Finding> o, LayerFacts f)
    {
        void Stop(string code, string title, string detail, string fix) => o.Add(new Finding(code, Severity.Stop, title, detail, fix));
        void Warn(string code, string title, string detail, string fix) => o.Add(new Finding(code, Severity.Warning, title, detail, fix));
        void Info(string code, string title, string detail) => o.Add(new Finding(code, Severity.Info, title, detail));

        // A copy that is already there comes first: it is what stops a second map from starting a second move.
        foreach (var c in f.ExistingCopies)
        {
            var where = $"\"{c.Title}\", moved by {c.MovedBy} on {c.MovedOn.ToString("MMM d", CultureInfo.InvariantCulture)}";
            switch (c.State)
            {
                case MoveState.Copying:
                    Stop("copy-in-progress", "A copy of this layer is still running or stopped part way",
                        $"{where}, is not finished. It is marked incomplete on the portal and must not be used.",
                        "Open that move and finish it, or ask its owner to cancel it.");
                    break;
                case MoveState.SwitchedBack:
                    Info("moved-before", "This layer was moved and then switched back", $"{where}. The move was abandoned, and a new one starts fresh.");
                    break;
                default:
                    Warn("already-moved", "This layer was already moved to GratisGIS", $"{where}. Switch this map to it instead of making a second copy.",
                        "Use the existing copy, or go on to copy again over it.");
                    break;
            }
        }

        // What cannot be carried at all.
        if (f.HasZ || f.HasM)
            Stop("z-or-m", "The layer has Z or M values", "GratisGIS stores flat shapes. Z (height) and M (measure) values would be lost.", "Move a copy without Z and M, or wait until they are supported.");
        if (f.InTopology)
            Stop("topology", "The layer is part of a topology", "Topology rules and the shared edges they keep do not exist in GratisGIS.", "Remove it from the topology in a copy, or leave the layer where it is.");
        if (f.InNetwork)
            Stop("network", "The layer is part of a network", "Network membership (a utility or geometric network) does not come across.", "Move a copy that is not in the network, or leave the layer where it is.");
        if (f.IsArchiveClass)
            Stop("archive", "The layer is an archive class", "Its history is kept in a form the add-in cannot read as one layer.", "Move the current data from a copy that is not archived.");
        foreach (var r in f.Relationships)
        {
            var other = $"\"{r.OtherTable}\" through \"{r.Name}\"";
            if (r.Cardinality == Cardinality.ManyToMany)
                Stop("relationship-many", "A many-to-many relationship", $"The layer is related to {other}. GratisGIS has one parent for each record.", "Remove the relationship in a copy, or leave the layer where it is.");
            else if (r.Attributed)
                Stop("relationship-attributed", "A relationship that carries its own attributes", $"The layer is related to {other}, and the relationship holds data of its own.", "Move the data in a copy without the relationship attributes.");
            else if (r.OtherDatastore)
                Stop("relationship-elsewhere", "A relationship to another geodatabase", $"The layer is related to {other} in a different geodatabase, so the two cannot move together.", "Move both from one geodatabase.");
            else
                Stop("relationship-group", "The layer is related to other tables",
                    $"It is related to {other}. Related tables have to move together with their parent, and that is not built yet.",
                    "Leave it until the move can carry a group of related tables.");
        }
        if (f.Versioning.Kind != VersioningKind.None && !f.Versioning.DefaultReadable)
            Stop("version-unreadable", "The Default version cannot be read", "The layer is versioned, and the add-in cannot open the Default version with this connection.", "Ask for a connection that can open the Default version.");

        // A layer with no way to name its own coordinate system cannot be moved safely.
        if (f.HasGeometry && f.SourceWkid is null)
            Stop("no-coordinate-system", "The layer has no coordinate system", "Without one the shapes cannot be placed on the portal's map.", "Define the coordinate system in the geodatabase first.");
        else if (f.HasGeometry && f.SourceWkid is { } wkid && wkid != 4326)
        {
            if (string.IsNullOrWhiteSpace(f.Transformation))
                Stop("transformation", $"No transformation is set from coordinate system {wkid} to WGS 84",
                    "A layer in this system needs a named transformation, or it can be a metre off. The portal stores WGS 84 and does not choose one itself.",
                    "Pick the transformation your organization uses and run the check again.");
            else
                Warn("reproject", $"Shapes are stored in WGS 84, one way (from coordinate system {wkid})",
                    $"Pro converts them with \"{f.Transformation}\" and the report names it. Edits made on the portal are in WGS 84 from then on.",
                    "Accept the transformation shown, or pick another before copying.");
        }

        // Fields.
        var seen = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var fld in f.Fields)
        {
            if (seen.TryGetValue(fld.Name, out var first) && first != fld.Name)
                Stop("name-case", $"Two fields differ only by capital letters: {first} and {fld.Name}", "The portal treats field names as one name whatever their capitals.", "Rename one of them in a copy.");
            else seen[fld.Name] = fld.Name;
            if (PortalFieldNames.Contains(fld.Name, StringComparer.OrdinalIgnoreCase))
                Stop("name-reserved", $"The field {fld.Name} has a name the portal keeps for itself", "The portal writes a field of this name on every layer, or reserves it.", "Rename the field in a copy.");
            if (fld.Kind is FieldKind.Blob or FieldKind.Raster or FieldKind.Xml)
                Stop("field-binary", $"The field {fld.Name} holds {(fld.Kind == FieldKind.Raster ? "a raster" : fld.Kind == FieldKind.Xml ? "XML" : "binary data")}", "GratisGIS fields hold text, numbers, dates and ids.", "Leave the field out of a copy, or move the files as attachments.");
            if (fld.Kind == FieldKind.TimeOnly)
                Warn("time-only", $"The field {fld.Name} holds a time of day", "It comes across as text in the form HH:MM:SS, not as a time.", "Accept that, or leave the field out.");
            if (fld.Kind is FieldKind.Date or FieldKind.TimestampOffset or FieldKind.DateOnly)
            {
                if (fld.Kind == FieldKind.Date && !fld.TimeZoneKnown)
                    Stop("date-zone", $"No time zone is set for {fld.Name}", "The portal stores dates as moments in time. Without a zone, every value could be off by hours.", "Tell the add-in which time zone these values are in. It is written into the report.");
                else if (fld.Kind == FieldKind.Date)
                    Info("date-ok", $"{fld.Name}: dates carry as moments, to the millisecond", "SQL Server datetime values are cut to whole milliseconds, not rounded.");
            }
            if (fld.Kind == FieldKind.BigInteger && fld.BigNumbers > 0)
                Stop("big-numbers", $"{Plural(fld.BigNumbers, "value", "values")} in {fld.Name} are too large to keep exact", "JSON numbers lose digits above 9,007,199,254,740,991.", "Carry the field as text, or leave the field out.");
            if (fld.Kind is FieldKind.Double or FieldKind.Single && fld.NotANumber > 0)
                Stop("not-a-number", $"{Plural(fld.NotANumber, "value", "values")} in {fld.Name} are not numbers (NaN or infinity)", "They cannot be stored or compared.", "Clear them in a copy, then run the check again.");
            if (fld.Kind == FieldKind.Text && fld.OverLongText > 0)
                Stop("text-too-long", $"{Plural(fld.OverLongText, "value", "values")} in {fld.Name} are longer than the portal field allows", "They would be cut, and a move never cuts.", "Shorten them in a copy, or raise the field's length on the portal first.");
            if (fld.Kind == FieldKind.Decimal && fld.Scale is { } sc && fld.Precision is { } pr && pr - sc > 15)
                Stop("decimal-precision", $"{fld.Name} has more digits than the portal keeps exactly", "More than 15 digits before the point lose exactness.", "Carry the field as text.");
            if (fld.FixedWidth)
                Warn("fixed-width", $"{fld.Name} is a fixed width text column", "Its values come back padded with spaces, and they are copied as stored, spaces included.", "Trim them in the database first if the spaces are not wanted.");
            if (fld.EmptyText > 0)
                Info("empty-text", $"{fld.Name}: {Plural(fld.EmptyText, "row holds", "rows hold")} an empty string", "Empty text and no value are kept apart.");
            if (fld.OutsideDomain > 0)
                Info("outside-domain", $"{Plural(fld.OutsideDomain, "feature holds", "features hold")} a code in {fld.Name} that is not in its list", "They are copied as they are.");
        }

        // Domains, pick lists.
        foreach (var d in f.Domains)
        {
            if (d.Kind == DomainKind.Range)
                Warn("range-domain", $"{d.Name} is a range domain", "The range is stored, but whether the portal refuses a value outside it is not proven.", "Accept that, or leave the range out.");
            else if (d.PortalList is { } m && !m.SameValues)
                Warn("pick-list-differs", $"A pick list named {d.Name} already exists, with other codes",
                    $"Only in the source: {Join(m.OnlyInSource)}. Only on the portal: {Join(m.OnlyOnPortal)}. The new codes are added to the shared list. None is removed or renamed.",
                    "Accept adding them, or rename the domain.");
            else if (d.PortalList is { } same && same.SameValues)
                Info("pick-list-same", $"{d.Name}: the portal already has this list", $"\"{same.Title}\" is used for {Plural(d.UsedByFields, "field", "fields")}.");
            else if (f.MayCreatePickLists == false)
                Stop("pick-list-permission", $"{d.Name} needs a pick list and you may not create one", "Pick lists are shared across the organization.", "Ask someone who may create pick lists to create it, then run the check again.");
            else
                Warn("pick-list-new", $"A new pick list called {d.Name} will be created", $"It is shared by the whole organization and used by {Plural(d.UsedByFields, "field", "fields")}.", "Confirm that the organization may get this list.");
        }
        if (f.SubtypeFields.Count > 0)
            Warn("subtypes", "The layer has subtypes", $"The code field ({string.Join(", ", f.SubtypeFields)}) and a list of code to name come across. Defaults and domains per subtype do not.", "Accept that, or rebuild the per subtype rules on the portal.");

        // Attachments.
        if (f.Attachments is { Count: > 0 } a)
        {
            if (a.Oversize.Count > 0)
                Stop("attachment-oversize", $"{Plural(a.Oversize.Count, "attachment is", "attachments are")} over 25 MB",
                    $"The portal takes files up to 25 MB. Largest: {string.Join(", ", a.Oversize.OrderByDescending(x => x.Bytes).Take(3).Select(x => $"{x.Name} ({Size(x.Bytes)})"))}.",
                    "Shrink those files, or decide to leave them in the retired archive.");
            if (a.ZeroByte > 0)
                Warn("attachment-empty", $"{Plural(a.ZeroByte, "attachment is", "attachments are")} empty (zero bytes)", "They are copied as empty files.", "Accept that, or remove them first.");
            if (a.SameNameOnOneFeature > 0)
                Warn("attachment-same-name", $"{Plural(a.SameNameOnOneFeature, "feature holds", "features hold")} two files with one name", "Both are kept. They are told apart by their contents.", "Accept that.");
            Info("attachments", $"{N(a.Count)} attachments, {Size(a.TotalBytes)}", "Each goes to the feature with the same id, and is checked by its contents. The original author and date are not kept: the portal records the move.");
        }

        // Versioning.
        if (f.Versioning.Kind != VersioningKind.None && f.Versioning.DefaultReadable)
        {
            var others = f.Versioning.Others.Count == 0 ? "There are no other versions."
                : $"There {(f.Versioning.Others.Count == 1 ? "is 1 other version" : $"are {f.Versioning.Others.Count} other versions")} ({string.Join(", ", f.Versioning.Others.Take(5).Select(v => v.Name))}). Edits in those that have not been posted to Default will not come across.";
            Warn("versioned", "The layer is versioned: the Default version is copied as it is now", others + (f.Versioning.Kind == VersioningKind.Branch ? " Branch versioning has not been tested for this kind of copy yet." : ""),
                "Post or reconcile the versions you need first, then accept.");
        }
        if (f.HasCurves)
            Info("curves", "The layer has curved segments", "They are cut into short straight segments at a fixed tolerance. The report names it.");

        // Room for the copy: checked before anything is written, so a run does not fail hours in.
        if (f.Environment is { } e)
        {
            if (e.FreeDiskBytes < e.EstimatedExportBytes)
                Stop("disk-space", "There is not enough room on this computer", $"The export needs about {Size(e.EstimatedExportBytes)} and {Size(e.FreeDiskBytes)} is free.", "Free some space or pick another drive for the export.");
            var need = e.EstimatedExportBytes + (f.Attachments?.TotalBytes ?? 0);
            if (e.QuotaRemainingBytes is { } q && q < need)
                Stop("quota", "The organization does not have enough storage", $"The copy needs about {Size(need)} and {Size(q)} is left.", "Ask an administrator to raise the limit, or free space on the portal.");
            if (e.UploadLimitBytes is { } lim && e.EstimatedExportBytes > lim)
                Info("chunked-upload", "The export is larger than one upload", $"It is about {Size(e.EstimatedExportBytes)} and one upload takes {Size(lim)}, so it is sent in parts, and can be resumed.");
        }

        Info("count", $"{Plural(f.FeatureCount, "feature", "features")}, {Plural(f.Fields.Count, "field", "fields")}, {Plural(f.Domains.Count, "domain", "domains")}",
            f.Attachments is { Count: > 0 } ? "Features, fields, pick lists and attachments come across." : "Features, fields and pick lists come across.");
    }

    private static string Join(IReadOnlyList<string> values) => values.Count == 0 ? "none" : string.Join(", ", values.Take(6)) + (values.Count > 6 ? " and others" : "");
}
