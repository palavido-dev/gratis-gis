// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

// ====================================================================================================
// What the pane offers for each finding the check can report: the kind of help, the button text, what the
// button does in plain words, and the place to open. Nothing here changes data. A code this table does not
// know is "you fix it" with no button, so a forgotten code never offers a fix or reads as ready.
// ====================================================================================================

/// <summary>What the person can do about one finding.</summary>
public enum FixKind
{
    /// <summary>Nothing to do. Shown under Details.</summary>
    Info,
    /// <summary>A change on the way across that needs no fix. The person ticks "I understand" (or Accept notes).</summary>
    Acknowledge,
    /// <summary>The person picks one of several ways. Nothing is picked for them.</summary>
    Choice,
    /// <summary>The fix loses data in the copy, so it always asks for a yes first.</summary>
    Yes,
    /// <summary>Only the person can fix it, in their own layer, table or settings. The pane opens the place.</summary>
    You,
    /// <summary>The add-in has not read this yet. Never a fix.</summary>
    NotChecked,
}

/// <summary>The place the pane opens for the person.</summary>
public enum IssuePlace { None, AttributeTable, LayerProperties, DefineProjection, RelatedTable, ExportFolder }

/// <param name="ActionLabel">The button text, or null when there is no button.</param>
/// <param name="WhatItDoes">One sentence saying what the button changes. It always says the source is not touched.</param>
public sealed record IssueAdvice(FixKind Kind, string? ActionLabel, string? WhatItDoes, IssuePlace Place = IssuePlace.None)
{
    private static readonly IssueAdvice Unknown = new(FixKind.You, null, null);
    private const string CopyOnly = "Your layer and its geodatabase are not changed.";

    private static readonly Dictionary<string, IssueAdvice> Table = new(StringComparer.Ordinal)
    {
        // The map's filter.
        ["definition-query"] = new(FixKind.Choice, "Choose rows", "Every row is moved, including the rows the map hides. Your layer keeps its definition query in Pro. " + CopyOnly),
        ["definition-query-not-read"] = new(FixKind.NotChecked, null, null),
        // Data lost in the copy: always a yes.
        ["z-or-m-points"] = new(FixKind.Yes, "Keep as fields", "Heights (Z) and measures (M) are kept as number fields in the copy. " + CopyOnly),
        ["z-or-m"] = new(FixKind.Yes, "Move without Z and M", "The values are not kept: lines and polygons cannot hold them yet. Or leave the layer out. " + CopyOnly),
        ["field-binary"] = new(FixKind.Yes, "Leave the field out", "The field is left out of the copy. " + CopyOnly),
        ["not-a-number"] = new(FixKind.Yes, "Leave those cells empty", "The values that are not numbers are left empty in the copy. " + CopyOnly),
        ["attachment-oversize"] = new(FixKind.Yes, "Skip those files", "The files over the limit are not copied and are listed in the report. " + CopyOnly),
        // Guided choices.
        ["name-case"] = new(FixKind.Choice, "Rename in the copy", "One of the two fields gets a new name in the copy. " + CopyOnly),
        ["name-reserved"] = new(FixKind.Choice, "Rename in the copy", "The field gets another name in the copy. " + CopyOnly),
        ["pick-list-differs"] = new(FixKind.Choice, "Choose a pick list", "Use the portal's list, or make a new list with another name. " + CopyOnly),
        ["date-zone"] = new(FixKind.Choice, "Choose the time zone", "The zone the dates were entered in, used for this move. " + CopyOnly),
        ["transformation-no-step"] = new(FixKind.Choice, "Choose a datum step", "The step Pro uses to reach WGS 84, used for this move. " + CopyOnly),
        ["reproject-no-step"] = new(FixKind.Choice, "Choose a datum step", "The step Pro uses to reach WGS 84, used for this move. " + CopyOnly),
        ["big-numbers"] = new(FixKind.Choice, "Carry as text", "The field is carried as text in the copy so no digit is lost. " + CopyOnly),
        ["decimal-precision"] = new(FixKind.Choice, "Carry as text", "The field is carried as text in the copy so no digit is lost. " + CopyOnly),
        ["text-too-long"] = new(FixKind.Yes, "Cut at the limit", "The text is cut at the limit in the copy, or you shorten it in your own table. " + CopyOnly, IssuePlace.AttributeTable),
        ["copy-in-progress"] = new(FixKind.Choice, "Choose", "Carry on with the copy that is there, or start again. " + CopyOnly),
        ["already-moved"] = new(FixKind.Choice, "Choose", "Use the copy that is there, or start a new one. " + CopyOnly),
        ["published-copy"] = new(FixKind.Choice, "Choose", "Look at the layer that is there, then use it or start a new copy. " + CopyOnly),
        // Only the person can fix these.
        ["read-failed"] = new(FixKind.You, "Open layer properties", "Opens the layer's properties. The pane changes nothing.", IssuePlace.LayerProperties),
        ["no-coordinate-system"] = new(FixKind.You, "Open Define Projection", "Opens the tool. You run it, and it changes your source.", IssuePlace.DefineProjection),
        ["coordinate-system-no-code"] = new(FixKind.You, "Open Define Projection", "Opens the tool. You run it, and it changes your source.", IssuePlace.DefineProjection),
        ["version-unreadable"] = new(FixKind.You, "Open layer properties", "Opens the layer's properties. The pane changes nothing.", IssuePlace.LayerProperties),
        ["relationship-many"] = new(FixKind.You, "Open related table", "Opens the related table. The pane changes nothing.", IssuePlace.RelatedTable),
        ["relationship-attributed"] = new(FixKind.You, "Open related table", "Opens the related table. The pane changes nothing.", IssuePlace.RelatedTable),
        ["relationship-elsewhere"] = new(FixKind.You, "Open related table", "Opens the related table. The pane changes nothing.", IssuePlace.RelatedTable),
        ["relationship-group"] = new(FixKind.You, "Open related table", "Opens the related table. The pane changes nothing.", IssuePlace.RelatedTable),
        ["pick-list-permission"] = new(FixKind.You, null, null),
        ["disk-space"] = new(FixKind.You, "Choose another folder", "The export goes to the folder you pick, for this move.", IssuePlace.ExportFolder),
        ["quota"] = new(FixKind.You, null, null),
        ["disk-estimate"] = new(FixKind.You, "Choose another folder", "The export goes to the folder you pick, for this move.", IssuePlace.ExportFolder),
        ["room-at-start"] = new(FixKind.Info, null, null),
        ["topology"] = new(FixKind.You, "Open layer properties", "Opens the layer's properties. The pane changes nothing.", IssuePlace.LayerProperties),
        ["network"] = new(FixKind.You, "Open layer properties", "Opens the layer's properties. The pane changes nothing.", IssuePlace.LayerProperties),
        ["archive"] = new(FixKind.You, "Open layer properties", "Opens the layer's properties. The pane changes nothing.", IssuePlace.LayerProperties),
        ["transformation"] = new(FixKind.Choice, "Choose a datum step", "The step Pro uses to reach WGS 84, used for this move. " + CopyOnly),
        ["reproject"] = new(FixKind.Acknowledge, null, null),
        ["subtypes"] = new(FixKind.Acknowledge, null, null),
        ["attachments"] = new(FixKind.Info, null, null),
        // Changes on the way across: understood, not fixed.
        ["versioned"] = new(FixKind.Acknowledge, null, null),
        ["reproject-same-datum"] = new(FixKind.Acknowledge, null, null),
        ["time-only"] = new(FixKind.Acknowledge, null, null),
        ["range-domain"] = new(FixKind.Acknowledge, null, null),
        ["pick-list-new"] = new(FixKind.Acknowledge, null, null),
        ["fixed-width"] = new(FixKind.Acknowledge, null, null),
        ["attachment-empty"] = new(FixKind.Acknowledge, null, null),
        ["attachment-same-name"] = new(FixKind.Acknowledge, null, null),
        // Information.
        ["abandoned-copy"] = new(FixKind.Info, null, null),
        ["moved-before"] = new(FixKind.Info, null, null),
        ["date-ok"] = new(FixKind.Info, null, null),
        ["empty-text"] = new(FixKind.Info, null, null),
        ["outside-domain"] = new(FixKind.Info, null, null),
        ["pick-list-same"] = new(FixKind.Info, null, null),
        ["curves"] = new(FixKind.Yes, "Use straight segments", "Curves are cut into short straight segments in the copy. " + CopyOnly),
        ["chunked-upload"] = new(FixKind.Info, null, null),
        ["count"] = new(FixKind.Info, null, null),
        ["copies-local"] = new(FixKind.Info, null, null),
    };

    /// <summary>The advice for a finding. A "not read" finding is always NotChecked, whatever its code, and an unknown code is "you fix it".</summary>
    public static IssueAdvice For(Finding f)
    {
        if (f.Severity == Severity.NotChecked) return new IssueAdvice(FixKind.NotChecked, null, null);
        if (!Table.TryGetValue(f.Code, out var a)) return Unknown;
        // A table entry never lowers the severity the check gave: a Stop is never Info, a Warning is never Info.
        if (a.Kind is FixKind.Info or FixKind.Acknowledge && f.Severity == Severity.Stop) return Unknown;
        if (a.Kind == FixKind.Info && f.Severity == Severity.Warning) return new IssueAdvice(FixKind.Acknowledge, null, null);
        return a;
    }

    internal static bool Knows(string code) => Table.ContainsKey(code);
}

/// <summary>Where one layer stands, for the list in the pane.</summary>
public enum LayerState
{
    /// <summary>Nothing stops the move and every note has been accepted.</summary>
    Ready,
    /// <summary>Nothing stops the move; notes still need to be accepted.</summary>
    ReadyWithNotes,
    /// <summary>A stop the person settles with a choice or a yes inside the pane.</summary>
    NeedsChoice,
    /// <summary>A stop only the person can fix elsewhere.</summary>
    NeedsYou,
    /// <summary>The add-in did not read everything, or the check did not finish.</summary>
    CouldNotCheck,
}

public static class LayerStatus
{
    /// <summary>The state of a result. The worst thing in it wins, and anything unread is never ready.</summary>
    public static LayerState Of(CheckResult r) => Of(r, null);

    /// <summary>
    /// The state once the person's choices are counted. A choice settles only a finding that is a Choice or a Yes, and only when
    /// <see cref="LayerChoices.Settles"/> says so. Nothing else is ever cleared by a choice.
    /// </summary>
    public static LayerState Of(CheckResult r, LayerChoices? choices)
    {
        if (!r.Complete) return LayerState.CouldNotCheck;
        bool Open(Finding f) => !(IssueAdvice.For(f).Kind is FixKind.Choice or FixKind.Yes && choices is not null && choices.Settles(f));
        var stops = r.Stops.Where(Open).ToList();
        if (stops.Any(s => IssueAdvice.For(s).Kind is not (FixKind.Choice or FixKind.Yes))) return LayerState.NeedsYou;
        if (stops.Count > 0) return LayerState.NeedsChoice;
        if (r.NotChecked.Any()) return LayerState.CouldNotCheck;
        // Any finding that needs a choice or a yes keeps the layer from being ready, whatever severity the check gave it.
        if (r.Findings.Where(Open).Any(w => IssueAdvice.For(w).Kind is FixKind.Choice or FixKind.Yes)) return LayerState.NeedsChoice;
        // Ready once every note that can be accepted has been; a warning of any other kind never counts as accepted.
        bool OpenNote(KeyedFinding k) => IssueAdvice.For(k.Finding).Kind is not (FixKind.Choice or FixKind.Yes) && !(choices?.AcceptedNotes.ContainsKey(k.Key) ?? false);
        return r.KeyedWarnings.Any(OpenNote) ? LayerState.ReadyWithNotes : LayerState.Ready;
    }

    /// <summary>The warnings "Accept notes" may tick: only the kind that needs no fix, each by its own key.</summary>
    public static IReadOnlyList<KeyedFinding> AcceptableNotes(CheckResult r) =>
        r.KeyedWarnings.Where(k => IssueAdvice.For(k.Finding).Kind == FixKind.Acknowledge).ToList();

    /// <summary>The notes in this result that the person has not accepted yet.</summary>
    public static IReadOnlyList<KeyedFinding> OpenNotes(CheckResult r, LayerChoices choices) =>
        AcceptableNotes(r).Where(k => !choices.AcceptedNotes.ContainsKey(k.Key)).ToList();

    /// <summary>Records only the notes of this result that are still open and whose keys were shown. A key from another result, or one already accepted, is ignored. Returns how many were recorded.</summary>
    public static int AcceptNotes(CheckResult r, LayerChoices choices, IEnumerable<string> shownKeys)
    {
        var shown = new HashSet<string>(shownKeys, StringComparer.Ordinal);
        var open = OpenNotes(r, choices).Where(k => shown.Contains(k.Key)).ToList();
        foreach (var k in open) choices.AcceptedNotes[k.Key] = k.Finding.Title;
        return open.Count;
    }

    /// <summary>Records every open note of the result. Only the acknowledge kind is ever recorded: no choice, yes or stop is accepted this way. Returns how many were recorded.</summary>
    public static int AcceptNotes(CheckResult r, LayerChoices choices)
    {
        var open = OpenNotes(r, choices);
        foreach (var k in open) choices.AcceptedNotes[k.Key] = k.Finding.Title;
        return open.Count;
    }

    /// <summary>The headline for the whole list: how many layers are ready and how many need the person.</summary>
    public static string MapHeadline(IReadOnlyCollection<LayerState> states)
    {
        if (states.Count == 0) return "No layers to check.";
        var ready = states.Count(s => s is LayerState.Ready or LayerState.ReadyWithNotes);
        var open = states.Count - ready;
        if (open == 0) return states.Count == 1 ? "The layer is ready to move" : $"All {states.Count} layers are ready to move";
        return $"{ready} {(ready == 1 ? "layer" : "layers")} ready, {open} need{(open == 1 ? "s" : "")} attention";
    }
}
