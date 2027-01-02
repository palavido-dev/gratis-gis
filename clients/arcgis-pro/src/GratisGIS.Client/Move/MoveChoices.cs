// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Globalization;

namespace GratisGIS.Client.Move;

// ====================================================================================================
// What the person chose for one layer in the Move pane. Choices last for the session and go in the
// report; nothing is saved in the Pro project. A choice never changes the source: it is a setting for the
// move, or a change to the copy. Nothing here is read by the copy yet (the copy stays behind MoveGate), so a
// choice settles a finding in the pane and in the report and does nothing more.
// ====================================================================================================

/// <summary>Which rows a layer with a definition query moves. Never chosen for the person.</summary>
public enum RowScope { NotChosen, OnlyShown, All }

/// <summary>The choices made for one layer. Source field names are matched exactly, capitals included: a layer can hold both Type and TYPE.</summary>
public sealed class LayerChoices
{
    /// <summary>False until the export can take a where clause and the proof compares the filtered rows on both sides. Until then "only the rows shown" settles nothing and the pane must not offer it.</summary>
    public const bool OnlyShownBuilt = false;
    /// <summary>Every source field name of the layer, when known. It lets a name clash stay open while renamed fields still clash (three fields that differ only by capitals).</summary>
    public IReadOnlyList<string>? KnownFields { get; set; }
    public RowScope Rows { get; set; } = RowScope.NotChosen;
    /// <summary>Z and M: for points they are kept as number fields in the copy, for lines and polygons they are not kept. Either way the person said yes.</summary>
    /// <summary>A yes to keeping Z and M as number fields (points). It never counts as a yes to dropping them.</summary>
    public bool ZmKeptAsFields { get; set; }
    /// <summary>A yes to moving lines and polygons without Z and M.</summary>
    public bool ZmDropped { get; set; }
    /// <summary>Curves are cut into straight segments in the copy.</summary>
    public bool CurvesAccepted { get; set; }
    /// <summary>The datum step to WGS 84 for this move, as Pro names it. Never a guess.</summary>
    public string? DatumStep { get; set; }
    /// <summary>What the person read on the button for <see cref="DatumStep"/> (the step's name, or its place in Pro's list). The report prints this, never the raw identity.</summary>
    public string? DatumStepName { get; set; }
    /// <summary>Notes the person accepted, by the key of the finding in this look, with the title the report prints. A note is information, so accepting one never makes a layer more ready; it only goes in the report.</summary>
    public Dictionary<string, string> AcceptedNotes { get; } = new();
    public string? ExportFolder { get; set; }
    public bool SkipOversizeAttachments { get; set; }
    /// <summary>Source field name to the name it gets in the copy.</summary>
    public Dictionary<string, string> Renames { get; } = new(StringComparer.Ordinal);
    /// <summary>Field to the time zone its dates were entered in.</summary>
    public Dictionary<string, string> DateZones { get; } = new(StringComparer.Ordinal);
    public HashSet<string> NumbersAsText { get; } = new(StringComparer.Ordinal);
    public HashSet<string> CutLongText { get; } = new(StringComparer.Ordinal);
    public HashSet<string> EmptyNotANumber { get; } = new(StringComparer.Ordinal);
    public HashSet<string> LeaveOutFields { get; } = new(StringComparer.Ordinal);
    /// <summary>Pick list (domain) name to what to do: true uses the portal's list, false makes a new one.</summary>
    public Dictionary<string, bool> UsePortalList { get; } = new(StringComparer.Ordinal);

    /// <summary>True when these choices settle the finding. A finding this does not know is never settled: nothing is assumed.</summary>
    public bool Settles(Finding f)
    {
        bool Has(HashSet<string> set) => f.Subject is not null && set.Contains(f.Subject);
        return f.Code switch
        {
            "definition-query" => Rows == RowScope.All || (Rows == RowScope.OnlyShown && OnlyShownBuilt),
            "z-or-m-points" => ZmKeptAsFields,
            "z-or-m" => ZmDropped,
            "curves" => CurvesAccepted,
            "transformation-no-step" or "transformation" or "reproject-no-step" => !string.IsNullOrWhiteSpace(DatumStep),
            "name-case" => NameClashSettled(f),
            "name-reserved" => f.Subject is not null && Renames.ContainsKey(f.Subject),
            "field-binary" => Has(LeaveOutFields),
            "not-a-number" => Has(EmptyNotANumber),
            "text-too-long" => Has(CutLongText),
            "big-numbers" or "decimal-precision" => Has(NumbersAsText),
            "date-zone" => f.Subject is not null && DateZones.ContainsKey(f.Subject),
            "pick-list-differs" => f.Subject is not null && UsePortalList.ContainsKey(f.Subject),
            "attachment-oversize" => SkipOversizeAttachments,
            _ => false,
        };
    }

    private bool NameClashSettled(Finding f)
    {
        var touched = (f.Subject is not null && Renames.ContainsKey(f.Subject)) || (f.Also is not null && Renames.ContainsKey(f.Also));
        if (!touched) return false;
        if (KnownFields is null) return true;
        // Settled only when neither field's final name still matches another final name, whatever its capitals.
        var final = FinalNames(KnownFields);
        bool Free(string? src)
        {
            if (src is null) return true;
            var mine = LeaveOutFields.Contains(src) ? null : (Renames.TryGetValue(src, out var r) ? r : src);
            return mine is null || final.Count(n => string.Equals(n, mine, StringComparison.OrdinalIgnoreCase)) <= 1;
        }
        return Free(f.Subject) && Free(f.Also);
    }

    /// <summary>The names the copy's fields will have: renames applied, left-out fields dropped. Pass this as the taken names when proposing or checking a rename, so two fields never get the same new name.</summary>
    public IReadOnlyList<string> FinalNames(IEnumerable<string> sourceFields) =>
        sourceFields.Where(n => !LeaveOutFields.Contains(n)).Select(n => Renames.TryGetValue(n, out var r) ? r : n).ToList();

    /// <summary>The lines for the report: what was chosen for this layer. Empty when nothing was.</summary>
    /// <summary>True when the final name is not used by another field of the copy (ignoring capitals) and is not one the portal keeps. The field's own current rename is ignored.</summary>
    public bool NameIsFree(string source, string name)
    {
        if (KnownFields is null) return false;
        var had = Renames.TryGetValue(source, out var prev);
        Renames.Remove(source);
        try
        {
            var others = FinalNames(KnownFields).Where(n => !string.Equals(n, source, StringComparison.Ordinal)).ToList();
            return !others.Contains(name, StringComparer.OrdinalIgnoreCase) && !MoveCheck.PortalFieldNames.Contains(name, StringComparer.OrdinalIgnoreCase);
        }
        finally { if (had) Renames[source] = prev!; }
    }

    public IReadOnlyList<string> ReportLines()
    {
        var l = new List<string>();
        if (Rows == RowScope.OnlyShown) l.Add("Rows: only the rows the map showed.");
        if (Rows == RowScope.All) l.Add("Rows: every row of the feature class.");
        if (ZmKeptAsFields) l.Add("Z and M: kept as number fields in the copy (points).");
        if (ZmDropped) l.Add("Z and M: not kept in the copy (lines and polygons).");
        if (CurvesAccepted) l.Add("Curves: cut into straight segments in the copy.");
        if (!string.IsNullOrWhiteSpace(DatumStep)) l.Add("Datum step to WGS 84: " + (string.IsNullOrWhiteSpace(DatumStepName) ? "the step you picked" : DatumStepName) + ".");
        if (!string.IsNullOrWhiteSpace(ExportFolder)) l.Add("Export folder: " + ExportFolder + ".");
        if (SkipOversizeAttachments) l.Add("Attachments over the limit: skipped, and listed in the move report.");
        foreach (var t in AcceptedNotes.Values.Order(StringComparer.Ordinal)) l.Add("Note accepted: " + t + ".");
        foreach (var kv in Renames.OrderBy(k => k.Key, StringComparer.Ordinal)) l.Add($"Field {kv.Key} is named {kv.Value} in the copy.");
        foreach (var kv in DateZones.OrderBy(k => k.Key, StringComparer.Ordinal)) l.Add($"Dates in {kv.Key}: you said they were entered in {kv.Value} (the layer did not say).");
        foreach (var n in NumbersAsText.Order(StringComparer.Ordinal)) l.Add($"Field {n} is carried as text.");
        foreach (var n in CutLongText.Order(StringComparer.Ordinal)) l.Add($"Text in {n} is cut at the portal's limit in the copy.");
        foreach (var n in EmptyNotANumber.Order(StringComparer.Ordinal)) l.Add($"Values in {n} that are not numbers are left empty in the copy.");
        foreach (var n in LeaveOutFields.Order(StringComparer.Ordinal)) l.Add($"Field {n} is left out of the copy.");
        foreach (var kv in UsePortalList.OrderBy(k => k.Key, StringComparer.Ordinal)) l.Add(kv.Value ? $"Pick list {kv.Key}: the portal's list is used." : $"Pick list {kv.Key}: a new list is made.");
        return l;
    }
}

/// <summary>A new name for a field that clashes, never a guess: the person can change it and the check runs again.</summary>
public static class RenameProposal
{
    /// <summary>The name with a number added until it is free. <paramref name="taken"/> holds every name in the copy and the names the portal keeps.</summary>
    public static string For(string name, IEnumerable<string> taken)
    {
        var used = new HashSet<string>(taken, StringComparer.OrdinalIgnoreCase);
        foreach (var r in MoveCheck.PortalFieldNames) used.Add(r);
        var stem = string.IsNullOrWhiteSpace(name) ? "field" : name.Trim();
        for (var i = 2; i < 1000; i++)
        {
            var candidate = stem + "_" + i.ToString(CultureInfo.InvariantCulture);
            if (!used.Contains(candidate)) return candidate;
        }
        return stem + "_" + Guid.NewGuid().ToString("N")[..6];
    }

    private static bool IsAsciiLetter(char c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');

    /// <summary>Why a name typed by the person cannot be used, or null when it can.</summary>
    public static string? Problem(string typed, IEnumerable<string> taken, string current)
    {
        var name = typed.Trim();
        if (name.Length == 0) return "Type a name.";
        if (name.Length > 63) return "Use 63 characters or fewer.";
        // The portal's own rule (field-rename.ts): a letter or underscore first, then letters, digits and underscores, all ASCII.
        if (!(IsAsciiLetter(name[0]) || name[0] == '_')) return "Start with a letter (A to Z) or an underscore.";
        if (name.Any(c => !(IsAsciiLetter(c) || (c >= '0' && c <= '9') || c == '_'))) return "Use the letters A to Z, numbers and underscores only.";
        if (MoveCheck.PortalFieldNames.Contains(name, StringComparer.OrdinalIgnoreCase)) return "The portal keeps that name for itself.";
        if (taken.Any(t => string.Equals(t, name, StringComparison.OrdinalIgnoreCase) && !string.Equals(t, current, StringComparison.OrdinalIgnoreCase)))
            return "Another field already has that name, whatever its capitals.";
        if (string.Equals(name, current, StringComparison.OrdinalIgnoreCase)) return "Type a different name.";
        return null;
    }
}
