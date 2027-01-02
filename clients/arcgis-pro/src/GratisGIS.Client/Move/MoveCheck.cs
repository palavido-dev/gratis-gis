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
    /// <summary>The check could not look at this, so it says nothing about it. A layer with any of these is not ready.</summary>
    NotChecked,
}

/// <param name="Code">Stable id, so the screen, the saved report and the tests refer to the same thing.</param>
/// <param name="Fix">What the person can do about it, in a sentence. Null for Info.</param>
/// <param name="Also">The other field when two fields clash (name-case): renaming either one settles it.</param>
/// <param name="Subject">The field or list the finding is about, when it is about one. A choice is matched to its finding by code and subject.</param>
public sealed record Finding(string Code, Severity Severity, string Title, string Detail, string? Fix = null, string? Subject = null, string? Also = null);

/// <summary>A finding with the key that names it inside one result: its position in the result's list, which is unique even when two findings read the same. Keys are only meaningful for the result they came from.</summary>
public sealed record KeyedFinding(string Key, Finding Finding);

/// <summary>
/// What a read-only check of a feature class says about a move. Every check ends as passed (no finding, or an
/// Info), a warning, a stop, or not checked. Only a layer where every check passed or was warned about is
/// <see cref="Ready"/>: a layer with a stop or with anything unchecked never looks ready.
/// </summary>
public sealed class CheckResult
{
    public required string Layer { get; init; }
    public IReadOnlyList<Finding> Findings { get; init; } = Array.Empty<Finding>();
    /// <summary>The datum steps the pane can offer for this layer. A step the person picks is a choice, never a default.</summary>
    public IReadOnlyList<DatumStepFacts> DatumOptions { get; init; } = Array.Empty<DatumStepFacts>();
    /// <summary>True only for a result that <see cref="MoveCheck.Evaluate"/> finished. A result built any other way never reads as ready.</summary>
    internal bool Complete { get; init; }
    /// <summary>Names this one result. Every look makes a new one, so a key from any other result never matches this one.</summary>
    internal string Id { get; init; } = Guid.NewGuid().ToString("N");
    /// <summary>The key of the finding at this position in <see cref="Findings"/>. It holds this result's id, so it means nothing for any other result.</summary>
    internal string KeyAt(int position) => Id + ":f" + position.ToString(CultureInfo.InvariantCulture);
    /// <summary>Every Stop, and any severity this code does not know: an unknown one never counts as clear.</summary>
    public IEnumerable<Finding> Stops => Findings.Where(f => f.Severity is not (Severity.Warning or Severity.Info or Severity.NotChecked));
    /// <summary>Each warning with its key. Accepting is done by this key, never by code or text, because two findings can read exactly alike.</summary>
    public IEnumerable<KeyedFinding> KeyedWarnings => Findings.Select((f, i) => new KeyedFinding(KeyAt(i), f)).Where(k => k.Finding.Severity == Severity.Warning);
    public IEnumerable<Finding> Warnings => Findings.Where(f => f.Severity == Severity.Warning);
    public IEnumerable<Finding> Infos => Findings.Where(f => f.Severity == Severity.Info);
    public IEnumerable<Finding> NotChecked => Findings.Where(f => f.Severity == Severity.NotChecked);
    /// <summary>True only when nothing stops the copy and nothing was left unchecked. Warnings still have to be accepted one by one.</summary>
    public bool Ready => Complete && Findings.All(f => f.Severity is Severity.Warning or Severity.Info);
    /// <summary>The title of the screen: "Check Parcels before moving".</summary>
    public string Heading => $"Check {Layer} before moving";
    /// <summary>One line for the top of the screen.</summary>
    public string Headline
    {
        get
        {
            if (!Complete) return "The check did not finish, so this layer is not ready to move.";
            var stops = Stops.Count();
            var open = NotChecked.Count();
            var openText = open == 1 ? "1 thing was not checked" : $"{open} things were not checked";
            if (stops > 0)
                return $"{(stops == 1 ? "1 stop" : $"{stops} stops")} must be dealt with first" + (open > 0 ? $", and {openText}." : ".");
            if (open > 0)
                return $"Not fully checked yet: {openText} in this version, so this layer is not ready to move.";
            var warnings = Warnings.Count();
            return warnings == 0 ? "Nothing stops this move." : $"{(warnings == 1 ? "1 warning" : $"{warnings} warnings")} to accept before the copy.";
        }
    }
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
        return new CheckResult { Layer = f.Name, Findings = list, DatumOptions = f.TransformationOptions, Complete = true };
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
        void Stop(string code, string title, string detail, string fix, string? subject = null, string? also = null) => o.Add(new Finding(code, Severity.Stop, title, detail, fix, subject, also));
        void Warn(string code, string title, string detail, string fix, string? subject = null) => o.Add(new Finding(code, Severity.Warning, title, detail, fix, subject));
        void Info(string code, string title, string detail) => o.Add(new Finding(code, Severity.Info, title, detail));

        void NotChecked(string code, string title, string detail) => o.Add(new Finding(code, Severity.NotChecked, title, detail));

        // Things the reader tried to read and could not: never "none".
        foreach (var fail in f.Failures)
            Stop("read-failed", $"{fail.What} could not be read", fail.Message, "Fix the connection or the permission and run the check again.");

        // A copy that is already there comes first: it is what stops a second map from starting a second move.
        if (f.ExistingCopies is null && f.SourceIsLocal)
            // A local source cannot be named the same way for everyone, so the portal cannot be asked. That is not a failed check: say what to do.
            Info("copies-local", "The portal cannot be asked about copies of a local source",
                "A local file geodatabase or shapefile cannot be matched on the portal. Before moving, look in the GratisGIS catalog for a layer you already made from it.");
        else if (f.ExistingCopies is null)
            NotChecked("copies-not-looked-up", "Copies already on the portal were not looked up",
                "Whether this layer was moved before is not known, so a second move could start." + (string.IsNullOrWhiteSpace(f.CopiesNotLookedUpBecause) ? "" : " " + f.CopiesNotLookedUpBecause));
        foreach (var c in f.ExistingCopies ?? Array.Empty<ExistingCopy>())
        {
            var on = c.MovedOn == default ? "an unknown date" : c.MovedOn.ToString("MMM d, yyyy", CultureInfo.InvariantCulture);
            if (c.PlainPublish)
            {
                // The portal lists layers made from this source; it cannot say whether one came from a move or from a plain publish.
                Warn("published-copy", "A layer from this source is already on the portal",
                    $"\"{c.Title}\", by {c.MovedBy}, on {on}. It may be a plain publish, which has no attachments, related tables or pick lists, and is not a full move.",
                    "Look at it before using it instead of a new copy.");
                continue;
            }
            var where = $"\"{c.Title}\", moved by {c.MovedBy} on {on}";
            switch (c.State)
            {
                case MoveState.Copying:
                    Stop("copy-in-progress", "A copy of this layer is still running or stopped part way",
                        $"{where}, is not finished. It is marked incomplete on the portal and must not be used.",
                        "Open that move and finish it, or ask its owner to cancel it.");
                    break;
                case MoveState.Abandoned:
                    Info("abandoned-copy", "A copy of this layer was started and abandoned",
                        $"{where}. It may be missing rows and stays private until you release it or copy again.");
                    break;
                case MoveState.SwitchedBack:
                    Info("moved-before", "This layer was moved and then switched back", $"{where}. A new move starts fresh.");
                    break;
                default:
                    Warn("already-moved", "This layer was already moved to GratisGIS", $"{where}. Switch this map to it instead of making a second copy.",
                        "Use the existing copy, or go on to copy again over it.");
                    break;
            }
        }

        // What cannot be carried at all.
        if (f.HasZ || f.HasM)
            {
            if (f.IsPoints == true)
                Stop("z-or-m-points", "The points have Z or M values", "GratisGIS stores flat shapes. The heights (Z) and measures (M) can be kept as number fields in the copy; the shapes themselves come across flat.", "Say yes to keeping them as fields, or leave the layer out.");
            else
                Stop("z-or-m", "The layer has Z or M values", "GratisGIS stores flat shapes, and lines and polygons cannot keep a height or measure for each vertex yet. Without a yes they are not moved.", "Say yes to moving without Z and M, or leave the layer out.");
        }
        // The copy holds every row of the feature class. A definition query we could not read may hide rows the map never shows.
        if (!f.DefinitionQueryRead)
            Stop("definition-query-not-read", "The definition query of the layer was not read", "The map may show only some rows. The copy would hold every row, so it could differ from what the map shows.", "Run the check again from the map, so the add-in can read the query from the layer.");
        else if (!string.IsNullOrWhiteSpace(f.DefinitionQuery))
            Stop("definition-query", "The layer has a definition query", $"The map shows only the rows that match the active definition query: {ReportText.Clean(f.DefinitionQuery)}. A move copies every row of the feature class, including the rows the map hides. The query stays on your layer in Pro.", "Choose to move all rows, or leave this layer out. Moving only the rows the map shows is not available in this version.");
        if (f.InTopology is null) NotChecked("topology-not-read", "Topology was not read", "Whether the layer is part of a topology is not known. Ask your geodatabase administrator, or check the layer in Catalog, before moving it. The check does not read topology for this kind of data source in this version.");
        if (f.InNetwork is null) NotChecked("network-not-read", "Network membership was not read", "Whether the layer is part of a utility or geometric network is not known. Ask your geodatabase administrator, or check the layer in Catalog, before moving it. The check does not read network membership in this version.");
        if (f.IsArchiveClass is null) NotChecked("archive-not-read", "Archiving was not read", "Whether the layer keeps its history as an archive class is not known. Ask your geodatabase administrator, or check the layer's properties in Catalog, before moving it. The check does not read archiving in this version.");
        if (f.InTopology == true)
            Stop("topology", "The layer is part of a topology", "Topology rules and the shared edges they keep do not exist in GratisGIS.", "Remove it from the topology in a copy, or leave the layer where it is.");
        if (f.InNetwork == true)
            Stop("network", "The layer is part of a network", "Network membership (a utility or geometric network) does not come across.", "Move a copy that is not in the network, or leave the layer where it is.");
        if (f.IsArchiveClass == true)
            Stop("archive", "The layer is an archive class", "Its history is kept in a form the add-in cannot read as one layer.", "Move the current data from a copy that is not archived.");
        if (f.Relationships is null && f.Failures.Count == 0)
            NotChecked("relationships-not-read", "Relationships were not read", "Whether the layer is related to other tables is not known.");
        foreach (var r in f.Relationships ?? Array.Empty<RelationshipFacts>())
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
        if (f.Versioning is null)
            NotChecked("versioning-not-read", "Versioning was not read", "Whether the layer is versioned is not known, so edits kept in other versions could be missed. Ask your geodatabase administrator, or check the layer's properties in Catalog, before moving it. The check does not read versioning in this version.");
        if (f.Versioning is { Kind: not VersioningKind.None, DefaultReadable: false })
            Stop("version-unreadable", "The Default version cannot be read", "The layer is versioned, and the add-in cannot open the Default version with this connection.", "Ask for a connection that can open the Default version.");

        // A layer with no way to name its own coordinate system cannot be moved safely.
        if (f.HasGeometry && f.SourceWkid is null)
            Stop("no-coordinate-system", "The layer has no coordinate system", "Without one the shapes cannot be placed on the portal's map.", "Define the coordinate system in the geodatabase first.");
        else if (f.HasGeometry && f.SourceWkid == 0)
            Stop("coordinate-system-no-code", "The layer's coordinate system has no standard code",
                "It is a custom system, so the add-in cannot tell GratisGIS which one it is, or pick a transformation for it.",
                "Set the layer to a standard coordinate system (one with a code) in a copy, then run the check again.");
        else if (f.HasGeometry && f.SourceWkid is { } wkid && wkid != 4326)
        {
            if (string.IsNullOrWhiteSpace(f.Transformation) && f.SourceGeographicWkid == 4326)
                // A projection on the WGS 84 datum (Web Mercator, a WGS 84 UTM zone) is only a change of map projection: no datum step exists and nothing shifts.
                Warn("reproject-same-datum", $"Shapes are converted to WGS 84 degrees (from coordinate system {wkid})",
                    "The layer is on the WGS 84 datum already, so no datum transformation is needed and nothing shifts.",
                    "Nothing to do.");
            else if (string.IsNullOrWhiteSpace(f.Transformation))
                Stop("transformation", $"No transformation is set from coordinate system {wkid} to WGS 84",
                    "A layer in this system needs a named transformation, or it can be a metre off. The portal stores WGS 84 and does not choose one itself.",
                    "Pick the transformation your organization uses and run the check again.");
            else if (ShapeTransformation.IsNoStep(f.Transformation))
            {
                if (f.SourceGeographicWkid is { } gcs && gcs == 4326)
                { /* the same datum as WGS 84: no datum step is needed, and nothing shifts */ }
                else if (f.SourceGeographicWkid is { } other && other != 0)
                    Stop("transformation-no-step", $"No datum step was found from coordinate system {wkid} to WGS 84",
                        $"The layer is on another datum (geographic system {other}), so shapes can shift by a metre or more when converted without a datum step.",
                        "Pick the transformation your organization uses and run the check again.");
                else
                    Warn("reproject-no-step", $"Shapes are stored in WGS 84 with no datum step (from coordinate system {wkid})",
                        "Pro found no datum step, and the layer's datum could not be read. If it is not the WGS 84 datum, shapes can shift by a metre or more.",
                        "Check that the datums are the same, or pick a datum transformation before copying.");
            }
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
                Stop("name-case", $"Two fields differ only by capital letters: {first} and {fld.Name}", "The portal treats field names as one name whatever their capitals.", "Rename one of them in a copy.", subject: fld.Name, also: first);
            else seen[fld.Name] = fld.Name;
            if (PortalFieldNames.Contains(fld.Name, StringComparer.OrdinalIgnoreCase))
                Stop("name-reserved", $"The field {fld.Name} has a name the portal keeps for itself", "The portal writes a field of this name on every layer, or reserves it.", "Rename the field in a copy.", subject: fld.Name);
            if (fld.Kind is FieldKind.Blob or FieldKind.Raster or FieldKind.Xml)
                Stop("field-binary", $"The field {fld.Name} holds {(fld.Kind == FieldKind.Raster ? "a raster" : fld.Kind == FieldKind.Xml ? "XML" : "binary data")}", "GratisGIS fields hold text, numbers, dates and ids.", "Leave the field out of a copy, or move the files as attachments.", subject: fld.Name);
            if (fld.Kind == FieldKind.TimeOnly)
                Warn("time-only", $"The field {fld.Name} holds a time of day", "It comes across as text in the form HH:MM:SS, not as a time.", "Accept that, or leave the field out.");
            if (fld.Kind is FieldKind.Date or FieldKind.TimestampOffset or FieldKind.DateOnly)
            {
                if (fld.Kind == FieldKind.Date && fld.TimeZoneKnown != true)
                    Stop("date-zone", fld.TimeZoneKnown is null ? $"The time zone of {fld.Name} has not been read yet" : $"No time zone is set for {fld.Name}", "The portal stores dates as moments in time. Without a known zone, every value could be off by hours.", "Tell the add-in which time zone these values are in. It is written into the report.", subject: fld.Name);
                else if (fld.Kind == FieldKind.Date)
                    Info("date-ok", $"{fld.Name}: dates carry as moments, to the millisecond", "SQL Server datetime values are cut to whole milliseconds, not rounded.");
            }
            if (fld.Kind == FieldKind.BigInteger && fld.BigNumbers > 0)
                Stop("big-numbers", $"{Plural(fld.BigNumbers, "value", "values")} in {fld.Name} are too large to keep exact", "JSON numbers lose digits above 9,007,199,254,740,991.", "Carry the field as text, or leave the field out.", subject: fld.Name);
            if (fld.Kind is FieldKind.Double or FieldKind.Single && fld.NotANumber > 0)
                Stop("not-a-number", $"{Plural(fld.NotANumber, "value", "values")} in {fld.Name} are not numbers (NaN or infinity)", "They cannot be stored or compared.", "Clear them in a copy, then run the check again.", subject: fld.Name);
            if (fld.Kind == FieldKind.Text && fld.OverLongText is > 0)
                Stop("text-too-long", $"{Plural(fld.OverLongText.Value, "value", "values")} in {fld.Name} are longer than the portal field allows", "They would be cut, and a move never cuts.", "Shorten them in a copy, or raise the field's length on the portal first.", subject: fld.Name);
            if (fld.Kind == FieldKind.Decimal && fld.Scale is { } sc && fld.Precision is { } pr && pr - sc > 15)
                Stop("decimal-precision", $"{fld.Name} has more digits than the portal keeps exactly", "More than 15 digits before the point lose exactness.", "Carry the field as text.", subject: fld.Name);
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
                    "Accept adding them, or rename the domain.", subject: d.Name);
            else if (d.PortalList is { } same && same.SameValues)
                Info("pick-list-same", $"{d.Name}: the portal already has this list", $"\"{same.Title}\" is used for {Plural(d.UsedByFields, "field", "fields")}.");
            else if (d.NotComparedBecause is { } notCompared)
                NotChecked("pick-list-not-compared", $"{d.Name}: not compared with the portal's lists", notCompared + " Whether the portal already holds this list, or would get a new one, is not known.");
            else if (f.MayCreatePickLists == false)
                Stop("pick-list-permission", $"{d.Name} needs a pick list and you may not create one", "Pick lists are shared across the organization.", "Ask someone who may create pick lists to create it, then run the check again.");
            else if (f.PortalListsCompared)
                Warn("pick-list-new", $"A new pick list called {d.Name} will be created", $"It is shared by the whole organization and used by {Plural(d.UsedByFields, "field", "fields")}.", "Confirm that the organization may get this list.");
        }
        if (f.Domains.Count > 0 && !f.PortalListsCompared)
            NotChecked("pick-lists-not-compared", "Pick lists were not compared with the portal's", "Whether the portal already holds each list, or would get a new one, is not known." + (string.IsNullOrWhiteSpace(f.PickListsNotComparedBecause) ? "" : " " + f.PickListsNotComparedBecause));
        if (f.Fields.Any(x => x.Kind == FieldKind.Text && x.OverLongText is null))
            NotChecked("text-length-not-read", "Text length was not checked", "Text longer than the portal field allows was not looked for, and a move never cuts text.");
        if (f.SubtypeFields.Count > 0)
            Warn("subtypes", "The layer has subtypes", $"The code field ({string.Join(", ", f.SubtypeFields)}) and a list of code to name come across. Defaults and domains per subtype do not.", "Accept that, or rebuild the per subtype rules on the portal.");

        // Attachments.
        if (!f.AttachmentsRead && f.Failures.Count == 0)
            NotChecked("attachments-not-read", "Attachments were not looked for", "Whether the layer has attachments is not known.");
        if (f.Attachments is { Count: > 0 } a)
        {
            if (a.Oversize is null || a.ZeroByte is null || a.SameNameOnOneFeature is null)
                NotChecked("attachment-sizes-not-read", "Attachment sizes were not read", "Files over the portal's size limit, empty files and repeated names were not looked for.");
            if (a.Oversize is { Count: > 0 })
                Stop("attachment-oversize", $"{Plural(a.Oversize.Count, "attachment is", "attachments are")} over {Size(a.LimitBytes ?? AttachmentLimit.DefaultBytes)}",
                    $"The portal takes files up to {Size(a.LimitBytes ?? AttachmentLimit.DefaultBytes)}. Largest: {string.Join(", ", a.Oversize.OrderByDescending(x => x.Bytes).Take(3).Select(x => $"{x.Name} ({Size(x.Bytes)})"))}.",
                    "Shrink those files, or decide to leave them in the retired archive.");
            if (a.ZeroByte is > 0)
                Warn("attachment-empty", $"{Plural(a.ZeroByte.Value, "attachment is", "attachments are")} empty (zero bytes)", "They are copied as empty files.", "Accept that, or remove them first.");
            if (a.SameNameOnOneFeature is > 0)
                Warn("attachment-same-name", $"{Plural(a.SameNameOnOneFeature.Value, "feature holds", "features hold")} two files with one name", "Both are kept. They are told apart by their contents.", "Accept that.");
            Info("attachments", $"{N(a.Count)} attachments, " + (a.TotalBytes is { } tb ? Size(tb) : "size not read yet"), "Each goes to the feature with the same id, and is checked by its contents. The original author and date are not kept: the portal records the move.");
        }

        // Versioning.
        if (f.Versioning is { Kind: not VersioningKind.None, DefaultReadable: true } v)
        {
            var others = v.Others.Count == 0 ? "There are no other versions."
                : $"There {(v.Others.Count == 1 ? "is 1 other version" : $"are {v.Others.Count} other versions")} ({string.Join(", ", v.Others.Take(5).Select(x => x.Name))}). Edits in those that have not been posted to Default will not come across.";
            Warn("versioned", "The layer is versioned: the Default version is copied as it is now", others + (v.Kind == VersioningKind.Branch ? " Branch versioning has not been tested for this kind of copy yet." : ""),
                "Post or reconcile the versions you need first, then accept.");
        }
        if (f.HasCurves is null)
            NotChecked("curves-not-read", "Curved segments were not looked for", "A curve left in the export would be refused, and this has not been checked.");
        else if (f.HasCurves == true)
            Warn("curves", "The layer has curved segments", "They are cut into short straight segments at a fixed tolerance. The report names it.", "Say yes to straight segments in the copy, or leave the layer out.");

        // Room for the copy: checked before anything is written, so a run does not fail hours in.
        if (f.Environment is null)
        {
            // Storage in the organization and the upload limit cannot be read before a move starts (the start gate reads them and refuses to move if it cannot).
            // The disk is read here, against a rough estimate, and only a clear shortfall is warned about.
            if (f.Disk is { } d)
            {
                if (d.FreeBytes < d.EstimatedExportBytes)
                    Warn("disk-estimate", "This computer may not have enough room", $"The export is roughly {Size(d.EstimatedExportBytes)} (an estimate of rows and shapes only; attachments are not counted) and {Size(d.FreeBytes)} is free.", "Free some space, or pick another drive for the export.");
                Info("room-at-start", "Storage and the upload limit are checked when the move starts",
                    "Storage in your organization and the upload limit are checked when the move starts. If there is not enough room, or it cannot be read, nothing is moved.");
            }
            else
                Info("room-at-start", "Room is checked when the move starts",
                    "Free space on this computer, storage in your organization and the upload limit are checked when the move starts. If there is not enough room, or it cannot be read, nothing is moved.");
        }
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
