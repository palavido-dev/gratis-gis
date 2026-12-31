// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

// ====================================================================================================
// The buttons the Move pane offers for a finding, and what each one records. Nothing here touches a layer,
// a geodatabase or the portal: a button writes a choice into <see cref="LayerChoices"/> and the report says so.
// A choice that loses data always asks for a yes first (NeedsYes), and never changes the person's source.
// ====================================================================================================

/// <param name="Id">Stable name of the button.</param>
/// <param name="Label">The button text.</param>
/// <param name="WhatItDoes">One sentence for the confirm step, saying what is lost or changed and that the source is not touched.</param>
/// <param name="NeedsYes">True when the choice loses data in the copy: the pane asks "Yes, do this" before it is recorded.</param>
public sealed record FixOption(string Id, string Label, string WhatItDoes, bool NeedsYes, string? Shown = null);

public static class FixOptions
{
    private const string CopyOnly = "Your layer and its geodatabase are not changed.";

    /// <summary>The buttons for a finding. Empty when the pane has none for it yet, so a finding never shows a button that does nothing.</summary>
    public static IReadOnlyList<FixOption> For(Finding f)
    {
        var kind = IssueAdvice.For(f).Kind;
        if (kind is not (FixKind.Choice or FixKind.Yes)) return Array.Empty<FixOption>();
        return f.Code switch
        {
            "definition-query" => new[] { new FixOption("rows-all", "Move all rows", "Every row of the feature class is copied, including the rows the map hides. The definition query stays on your layer in Pro. " + CopyOnly, false) },
            "z-or-m-points" => new[] { new FixOption("zm-keep", "Keep as fields", "Heights (Z) and measures (M) are kept as number fields in the copy. " + CopyOnly, true) },
            "z-or-m" => new[] { new FixOption("zm-drop", "Move without Z and M", "The heights and measures are not kept in the copy. " + CopyOnly, true) },
            "curves" => new[] { new FixOption("curves", "Use straight segments", "Curves are cut into short straight segments in the copy. " + CopyOnly, true) },
            "field-binary" => new[] { new FixOption("leave-out", "Leave the field out", "The field is left out of the copy. " + CopyOnly, true) },
            "not-a-number" => new[] { new FixOption("empty-nan", "Leave those cells empty", "The values that are not numbers are left empty in the copy. " + CopyOnly, true) },
            "text-too-long" => new[] { new FixOption("cut", "Cut at the limit", "The text is cut at the portal's limit in the copy. " + CopyOnly, true) },
            "big-numbers" or "decimal-precision" => new[] { new FixOption("as-text", "Carry as text", "The field is carried as text in the copy so no digit is lost, but it is no longer a number there. " + CopyOnly, false) },
            "attachment-oversize" => new[] { new FixOption("skip-attach", "Skip those files", "The files over the limit are not copied, and the move report lists them. " + CopyOnly, true) },
            "name-case" or "name-reserved" => new[] { new FixOption("rename", "Rename in the copy", "The field gets a new name in the copy, shown on the button. " + CopyOnly, false) },
            "pick-list-differs" => new[]
            {
                new FixOption("use-portal-list", "Use the portal's list", "The portal's list is used, and codes only in your layer are added to it, which changes that list for everything that shares it. " + CopyOnly, false),
                new FixOption("new-list", "Make a new list", "A new list is made with another name. " + CopyOnly, false),
            },
            _ => Array.Empty<FixOption>(),
        };
    }

    /// <summary>Time zones the picker lists, by standard (IANA) name, which is what the report records. The list is short on purpose and the person can only pick from it, so a typo can never become a zone.</summary>
    public static readonly IReadOnlyList<string> CommonZones = new[]
    {
        "UTC", "America/St_Johns", "America/Halifax", "America/New_York", "America/Toronto", "America/Chicago", "America/Winnipeg", "America/Denver",
        "America/Edmonton", "America/Phoenix", "America/Los_Angeles", "America/Vancouver", "America/Anchorage", "Pacific/Honolulu",
        "Europe/London", "Europe/Paris", "Europe/Berlin", "Australia/Sydney",
    };

    private static IReadOnlyList<string>? _allZones;

    /// <summary>Every zone the machine knows, by standard (IANA) name, the common ones first. Windows names are turned into standard names, so a layer entered in Brazil, Mexico or Asia can be settled. Only names on this list are ever accepted.</summary>
    public static IReadOnlyList<string> AllZones => _allZones ??= BuildAllZones();

    private static IReadOnlyList<string> BuildAllZones()
    {
        var list = new List<string>(CommonZones);
        var seen = new HashSet<string>(CommonZones, StringComparer.Ordinal);
        foreach (var z in IanaZones.All) if (seen.Add(z)) list.Add(z);
        // Anything else this machine can name in the standard form is added, so a newer zone is not missing.
        foreach (var z in TimeZoneInfo.GetSystemTimeZones())
        {
            var id = z.Id;
            if (!id.Contains('/') && id != "UTC" && TimeZoneInfo.TryConvertWindowsIdToIanaId(id, out var iana) && !string.IsNullOrEmpty(iana)) id = iana;
            if ((id.Contains('/') || id == "UTC") && seen.Add(id)) list.Add(id);
        }
        return list;
    }

    /// <summary>The option for one zone of a date-zone finding. A wrong zone moves every date by hours, so it always asks for a yes.</summary>
    public static FixOption? ForZone(Finding f, string zone) =>
        f.Code == "date-zone" && f.Subject is not null && AllZones.Contains(zone, StringComparer.Ordinal)
            ? new FixOption("zone:" + zone, "Use " + zone,
                $"Every date in {f.Subject} is read as entered in {zone}. A wrong zone shifts every date by hours in the copy. " + CopyOnly, true)
            : null;

    public static bool IsDatumCode(string code) => code is "transformation" or "transformation-no-step" or "reproject-no-step";

    /// <summary>One button per datum step Pro offers, in Pro's order. None is chosen until the person clicks.</summary>
    public static IReadOnlyList<FixOption> ForDatum(Finding f, IReadOnlyList<DatumStepFacts> steps)
    {
        if (!IsDatumCode(f.Code) || IssueAdvice.For(f).Kind is not (FixKind.Choice or FixKind.Yes)) return Array.Empty<FixOption>();
        // The person sees the step's name, or its place in the list. The raw identity is kept for the move and never shown.
        return steps.Select((t, i) =>
        {
            var shown = string.IsNullOrWhiteSpace(t.Name) ? $"step {i + 1}" : t.Name!;
            return new FixOption("datum:" + t.Identity, "Use " + shown,
                "Shapes are converted to WGS 84 with this datum step, and the report records it: " + shown + ". " + CopyOnly, true, shown);
        }).ToList();
    }

    /// <summary>The text on a rename button, so the person sees the new name before clicking.</summary>
    public static string? RenameName(Finding f, LayerChoices choices) =>
        f.Subject is null || choices.KnownFields is null ? null : RenameProposal.For(f.Subject, choices.FinalNames(choices.KnownFields));

    public static string RenameLabel(Finding f, LayerChoices choices)
    {
        var to = RenameName(f, choices);
        return to is null ? "Rename in the copy" : $"Rename {f.Subject} to {to}";
    }

    /// <summary>Records the option for the finding. Returns a plain reason when it could not (no field named, for instance), or null when it is recorded.</summary>
    public static string? Apply(Finding f, FixOption o, LayerChoices c, string? renameTo = null)
    {
        var s = f.Subject;
        if (o.Id.StartsWith("zone:", StringComparison.Ordinal))
        {
            var zone = o.Id["zone:".Length..];
            if (f.Subject is null || !AllZones.Contains(zone, StringComparer.Ordinal)) return "That time zone is not in the list.";
            c.DateZones[f.Subject] = zone; return null;
        }
        if (o.Id.StartsWith("datum:", StringComparison.Ordinal)) { c.DatumStep = o.Id["datum:".Length..]; c.DatumStepName = o.Shown; return null; }
        switch (o.Id)
        {
            case "rows-all": c.Rows = RowScope.All; return null;
            case "zm-keep": c.ZmKeptAsFields = true; return null;
            case "zm-drop": c.ZmDropped = true; return null;
            case "curves": c.CurvesAccepted = true; return null;
            case "skip-attach": c.SkipOversizeAttachments = true; return null;
        }
        if (s is null) return "This finding does not name a field, so the choice cannot be recorded.";
        switch (o.Id)
        {
            case "leave-out": c.LeaveOutFields.Add(s); return null;
            case "empty-nan": c.EmptyNotANumber.Add(s); return null;
            case "cut": c.CutLongText.Add(s); return null;
            case "as-text": c.NumbersAsText.Add(s); return null;
            case "use-portal-list": c.UsePortalList[s] = true; return null;
            case "new-list": c.UsePortalList[s] = false; return null;
            case "rename":
                if (c.KnownFields is null) return "The field names of the layer were not read, so a free name cannot be found.";
                var name = renameTo ?? RenameProposal.For(s, c.FinalNames(c.KnownFields));
                if (!c.NameIsFree(s, name)) return $"The name {name} is no longer free. Pick the rename again.";
                c.Renames[s] = name;
                return null;
            default: return "Unknown choice.";
        }
    }

    /// <summary>Takes the choice back, so the finding is open again.</summary>
    public static void Undo(Finding f, LayerChoices c)
    {
        var s = f.Subject;
        if (IsDatumCode(f.Code)) { c.DatumStep = null; c.DatumStepName = null; return; }
        if (f.Code == "date-zone" && s is not null) { c.DateZones.Remove(s); return; }
        switch (f.Code)
        {
            case "definition-query": c.Rows = RowScope.NotChosen; break;
            case "z-or-m-points": c.ZmKeptAsFields = false; break;
            case "z-or-m": c.ZmDropped = false; break;
            case "curves": c.CurvesAccepted = false; break;
            case "attachment-oversize": c.SkipOversizeAttachments = false; break;
            case "field-binary" when s is not null: c.LeaveOutFields.Remove(s); break;
            case "not-a-number" when s is not null: c.EmptyNotANumber.Remove(s); break;
            case "text-too-long" when s is not null: c.CutLongText.Remove(s); break;
            case "big-numbers" or "decimal-precision" when s is not null: c.NumbersAsText.Remove(s); break;
            case "name-case" or "name-reserved":
                if (s is not null) c.Renames.Remove(s);
                if (f.Also is not null) c.Renames.Remove(f.Also);
                break;
            case "pick-list-differs" when s is not null: c.UsePortalList.Remove(s); break;
        }
    }
}
