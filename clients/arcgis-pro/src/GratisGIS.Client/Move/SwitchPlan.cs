// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

// ====================================================================================================
// The switch and switching back, as a plan and text only. Nothing here repoints a layer, writes to a
// database or calls the portal: the screens read the plan, show its words and ask. The repoint itself
// is Pro work and is built later, on the PC.
// ====================================================================================================

/// <summary>Whether the source was hashed again right before the switch, and what it showed.</summary>
public enum SourceRecheck { NotRun, Unchanged, Changed }

/// <summary>What people changed in the GratisGIS copy since the move, from the portal's own history (counts only). Unknown counts are never zero.</summary>
public sealed record EditsSinceMove(bool Known, long Edited, long Added, long Deleted, long AttachmentEdits, long ChildRecordEdits)
{
    public static EditsSinceMove Unknown { get; } = new(false, 0, 0, 0, 0, 0);
    public static EditsSinceMove None { get; } = new(true, 0, 0, 0, 0, 0);

    /// <summary>
    /// Counts from the portal's history. When the history was capped (the portal kept only part of it) or any
    /// count is missing or negative, the result is Unknown, never a smaller number that reads as "no edits".
    /// </summary>
    public static EditsSinceMove FromHistory(bool historyCapped, long? edited, long? added, long? deleted, long? attachmentEdits, long? childRecordEdits)
    {
        if (historyCapped) return Unknown;
        if (edited is null or < 0 || added is null or < 0 || deleted is null or < 0
            || attachmentEdits is null or < 0 || childRecordEdits is null or < 0)
            return Unknown;
        return new EditsSinceMove(true, edited.Value, added.Value, deleted.Value, attachmentEdits.Value, childRecordEdits.Value);
    }
    /// <summary>True only when the counts are known and every one is zero.</summary>
    public bool IsNone => Known && Edited == 0 && Added == 0 && Deleted == 0 && AttachmentEdits == 0 && ChildRecordEdits == 0;
}

/// <summary>What the switch plan needs to know. Everything not known counts against the switch.</summary>
public sealed record SwitchInputs(
    string LayerName,
    MoveState? State,
    bool DbaConfirmedReadOnly,
    SourceRecheck Recheck,
    int OtherMapsWithTheSameLayer,
    /// <summary>True once the definition query was read from the layer itself. False blocks the switch: the map may show only some rows.</summary>
    bool DefinitionQueryRead = false,
    /// <summary>The layer's active definition query. Empty or null means none (only when <see cref="DefinitionQueryRead"/> is true).</summary>
    string? DefinitionQuery = null,
    /// <summary>The copy's fields, keyed by the source field name, for rewriting the query with the copy's names. Needed when there is a query; null blocks.</summary>
    IReadOnlyDictionary<string, CopyQueryField>? CopyFields = null,
    /// <summary>The ids and counts each side shows with the query, taken at one moment. Needed when there is a query; null blocks.</summary>
    QueryProof? QueryProof = null);

/// <summary>Whether a plan is for switching to GratisGIS or for switching back to SDE.</summary>
public enum SwitchDirection { Switch, SwitchBack }

public enum SwitchStepKind { RecordOldConnection, Repoint, ApplyDefinitionQuery, RecordSwitched, ShowRetirementChecklist, ExportChanges, TypedConfirmation }

public sealed record SwitchStep(SwitchStepKind Kind, string Text);

/// <summary>The plan for one switch or one switch back. <see cref="Blocks"/> are plain reasons it cannot go ahead; when there are none, <see cref="Steps"/> is what would happen, in order.</summary>
public sealed record SwitchPlan(
    bool Allowed,
    IReadOnlyList<string> Blocks,
    IReadOnlyList<string> Warnings,
    IReadOnlyList<SwitchStep> Steps,
    string Summary,
    string? TypedConfirmationPhrase = null,
    bool ExportChangesFirst = false,
    bool OfferCopyAgain = false,
    SwitchDirection Direction = SwitchDirection.Switch,
    /// <summary>The definition query to set on this map's layer after the repoint (with the copy's field names), when the old layer had one. It is the map's own query, never a filter on the portal layer.</summary>
    string? ApplyWhere = null)
{
    /// <summary>True when the typed words match the phrase the plan asks for (spaces at the ends and letter case do not matter).</summary>
    public bool TypedConfirmationOk(string? typed) =>
        TypedConfirmationPhrase is null || string.Equals((typed ?? "").Trim(), TypedConfirmationPhrase, StringComparison.OrdinalIgnoreCase);
}

public static class SwitchPlans
{
    /// <summary>The words the person types to switch back over edits made since the move.</summary>
    public const string SwitchBackPhrase = "SWITCH BACK";

    /// <summary>The plan for switching a verified layer to the GratisGIS copy in this map.</summary>
    public static SwitchPlan ForSwitch(SwitchInputs i)
    {
        var blocks = new List<string>();
        var warnings = new List<string>();
        var offerCopyAgain = false;

        if (i.State != MoveState.Verified)
        {
            blocks.Add(i.State switch
            {
                null => $"{i.LayerName} has not been copied yet, so there is nothing to switch to.",
                MoveState.Copying => $"{i.LayerName} is still being copied. A layer in that state is incomplete and is never switched.",
                MoveState.Copied => $"{i.LayerName} is copied but not checked yet. Check it first; nothing switches until every row has been compared.",
                MoveState.Switched => $"{i.LayerName} was already switched to GratisGIS.",
                MoveState.SwitchedBack => $"{i.LayerName} was switched back. Copy and check it again before switching.",
                MoveState.Abandoned => $"{i.LayerName} was abandoned. Copy and check it again before switching.",
                _ => $"{i.LayerName} cannot be switched from here.",
            });
        }
        if (!i.DbaConfirmedReadOnly)
            blocks.Add("Confirm that your database administrator has made the SDE layer read-only. Until then other projects, services and scripts can still edit SDE, and their edits never reach GratisGIS.");
        switch (i.Recheck)
        {
            case SourceRecheck.NotRun:
                blocks.Add("The source has not been checked again just before the switch. It is checked right before, so a late edit is not lost.");
                break;
            case SourceRecheck.Changed:
                blocks.Add("The source changed after it was copied. Copy it again, check it, and then switch.");
                offerCopyAgain = true;
                break;
        }
        // The copy holds every row of the feature class. A definition query the map applied has to come across, or the map shows more rows after the switch.
        string? applyWhere = null;
        if (!i.DefinitionQueryRead)
            blocks.Add("The layer's definition query was not read, so it is not known whether the map shows all of its rows. Check the layer again from the map.");
        else if (!string.IsNullOrWhiteSpace(i.DefinitionQuery))
        {
            var t = DefinitionQueryTranslator.Translate(i.DefinitionQuery, i.CopyFields);
            if (!t.Ok)
                blocks.Add($"{i.LayerName} has the definition query {ReportText.Clean(i.DefinitionQuery, 120)}. {t.Why}");
            else if (i.QueryProof is null)
                blocks.Add($"{i.LayerName} has a definition query. The rows it shows have not been compared with the rows GratisGIS would show, so it is not known that they are the same.");
            else if (!string.Equals(i.QueryProof.Where, t.Where, StringComparison.Ordinal))
                blocks.Add("The rows were compared with a different definition query than the one that would be set. Compare them again.");
            else if (!string.Equals(i.QueryProof.SourceWhere, i.DefinitionQuery.Trim(), StringComparison.Ordinal))
                blocks.Add("The layer's definition query is not the one the rows were compared under. Compare them again.");
            else if (!i.QueryProof.Equal)
            {
                var q = i.QueryProof;
                blocks.Add(q.SourceWith != q.PortalWith || q.SourceWithout != q.PortalWithout
                    ? $"With the definition query SDE shows {q.SourceWith:N0} rows and GratisGIS would show {q.PortalWith:N0}; without it SDE has {q.SourceWithout:N0} and GratisGIS {q.PortalWithout:N0}. The query is not carried over until they agree."
                    : "SDE and GratisGIS show the same number of rows with the definition query, but not the same rows. The query is not carried over.");
            }
            else if (!i.QueryProof.Informative)
                blocks.Add($"{i.LayerName} shows {(i.QueryProof.SourceWith == 0 || i.QueryProof.PortalWith == 0 ? "no rows" : "every row")} with its definition query today, so the rows cannot prove that GratisGIS would show the same ones once the data changes. The query is not carried over; ask your administrator or remove the query before the move.");
            else
                applyWhere = t.Where;
        }
        // The old connection is saved by the first step of the plan, so it is not a reason to refuse. The executor
        // runs no later step until it has been saved and read back (see SwitchExecutor).

        if (i.OtherMapsWithTheSameLayer > 0)
            warnings.Add(i.OtherMapsWithTheSameLayer == 1
                ? "One other map in this project holds the same SDE layer. It is listed so you can choose whether it is switched too."
                : $"{i.OtherMapsWithTheSameLayer} other maps in this project hold the same SDE layer. They are listed so you can choose which are switched too.");

        var steps = new List<SwitchStep>
        {
            new(SwitchStepKind.RecordOldConnection, "Save the layer's old connection: its data source, the version it read and its own definition query. It is kept in the project folder and on the portal item."),
            new(SwitchStepKind.Repoint, $"Point {i.LayerName} at the GratisGIS copy in this map. Its pop-up, symbols and labels stay. The project changes, the database does not."),
            new(SwitchStepKind.RecordSwitched, "Record the switch on the portal."),
            new(SwitchStepKind.ShowRetirementChecklist, "Show the retirement checklist for your database administrator."),
        };

        if (applyWhere is not null && applyWhere.Length > 0)
        {
            var q = i.QueryProof!;
            // GratisGIS compares text exactly. The rows matched today, but later edits may differ from what SDE would have shown.
            if (applyWhere.Contains('\'')) warnings.Add("GratisGIS compares text exactly (capital letters, spaces at the end). The rows matched today, but rows added later may show differently from what SDE showed.");
            steps.Insert(2, new(SwitchStepKind.ApplyDefinitionQuery,
                $"Give this map's layer the definition query {applyWhere}, so it shows the same rows as before. Both sides showed the same {q.SourceWith:N0} rows with it and {q.SourceWithout:N0} without it. The portal layer itself is not filtered."));
        }

        var allowed = blocks.Count == 0;
        var summary = allowed
            ? $"Use the GratisGIS copy of {i.LayerName} in this map. Your SDE data has not been changed."
            : $"{i.LayerName} cannot be switched yet.";
        return new SwitchPlan(allowed, blocks, warnings, allowed ? steps : Array.Empty<SwitchStep>(), summary, OfferCopyAgain: offerCopyAgain, ApplyWhere: allowed && applyWhere is { Length: > 0 } ? applyWhere : null);
    }

    /// <summary>
    /// The plan for switching back to SDE. It is only a repoint in the project: nothing is written to either database.
    /// With edits made in GratisGIS since the move (or counts that are not known) the person must type <see cref="SwitchBackPhrase"/>
    /// and the changes are exported to a file geodatabase first.
    /// </summary>
    public static SwitchPlan ForSwitchBack(string layerName, MoveState? state, EditsSinceMove edits, bool oldSourceCanBeOpened, string? retiredOn, DateTimeOffset movedAt)
    {
        var blocks = new List<string>();
        if (state != MoveState.Switched)
            blocks.Add($"{layerName} is not switched to GratisGIS, so there is nothing to switch back.");
        if (!oldSourceCanBeOpened)
            blocks.Add(retiredOn is { Length: > 0 }
                ? $"The SDE layer was retired on {retiredOn}, so it cannot be switched back to."
                : "The old SDE connection cannot be opened, so the layer cannot be switched back to it.");

        var since = movedAt.ToString("MMM d", System.Globalization.CultureInfo.InvariantCulture);
        string summary;
        string? phrase = null;
        var export = false;
        var warnings = new List<string>();
        if (edits.IsNone)
        {
            summary = $"Nobody edited the GratisGIS copy of {layerName} since {since}, so switching back loses nothing.";
        }
        else
        {
            phrase = SwitchBackPhrase;
            export = true;
            summary = edits.Known
                ? $"You are switching back to the SDE layer. People who edited the GratisGIS copy since {since} made {N(edits.Edited)} edits, added {N(edits.Added)} and deleted {N(edits.Deleted)} features"
                  + (edits.AttachmentEdits > 0 ? $", and changed {N(edits.AttachmentEdits)} attachments" : "")
                  + (edits.ChildRecordEdits > 0 ? $" and {N(edits.ChildRecordEdits)} related records" : "")
                  + ". Those edits stay in GratisGIS and will not appear in SDE. The add-in has not changed SDE. If you switch back and edit there, the two copies will differ."
                : $"You are switching back to the SDE layer. The add-in could not count the edits made to the GratisGIS copy since {since}, so it assumes there are some. Any such edits stay in GratisGIS and will not appear in SDE. If you switch back and edit there, the two copies will differ.";
            warnings.Add("A file geodatabase with the changes since the move is made first, so your database administrator can load them if they are needed.");
        }
        warnings.Add("A frozen SDE layer stays read-only until your database administrator opens it again.");

        var steps = new List<SwitchStep>();
        if (export) steps.Add(new(SwitchStepKind.ExportChanges, "Export the changes made in GratisGIS since the move to a file geodatabase."));
        if (phrase is not null) steps.Add(new(SwitchStepKind.TypedConfirmation, $"Type {phrase} to confirm."));
        steps.Add(new(SwitchStepKind.Repoint, $"Point {layerName} back at its old SDE connection. The project changes, neither database does."));
        steps.Add(new(SwitchStepKind.RecordSwitched, "Record on the portal that the layer was switched back."));

        var allowed = blocks.Count == 0;
        return new SwitchPlan(allowed, blocks, warnings, allowed ? steps : Array.Empty<SwitchStep>(), summary, phrase, export, false, SwitchDirection.SwitchBack);
    }

    private static string N(long n) => n.ToString("N0", System.Globalization.CultureInfo.InvariantCulture);

    /// <summary>The list for the database administrator, shown after a switch. The add-in never changes SDE; every line is theirs to do.</summary>
    public static IReadOnlyList<string> RetirementChecklist(string layerName, bool hasVersions)
    {
        var l = new List<string>
        {
            $"Your SDE data for {layerName} has not been changed by the add-in. To retire it, your database administrator does the following, in this order.",
            "1. Make the SDE layer read-only. Until then other projects, services and scripts can still edit it, and their edits never reach GratisGIS.",
            "2. Check that no other project, web service or script still uses the SDE layer.",
            "3. Rename the SDE layer so anything still using it fails loudly instead of quietly editing old data.",
            "4. Wait for the period your organization chose, then delete it. Keep a backup until then.",
        };
        if (hasVersions)
            l.Add("Versions in SDE are not copied. Keep them until the waiting period ends.");
        l.Add("To go back before step 3, switch the layer back in the add-in. That only changes the Pro project.");
        return l;
    }
}
