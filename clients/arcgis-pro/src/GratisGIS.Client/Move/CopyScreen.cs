// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

// ====================================================================================================
// The logic behind the Copy screen, with no Esri or WPF types: which buttons are on and why one is off, and what to tell the
// person when something stops. The WPF screen only shows what this says, so it is tested here without Pro.
// ====================================================================================================

public enum MessageKind { Info, Warning, Error }

/// <summary>Something to show the person: plain words, and what they can do next.</summary>
public sealed record ScreenMessage(MessageKind Kind, string Text, string? NextStep = null);

/// <param name="State">Where the layer stands on the portal (null when nobody has moved it).</param>
/// <param name="Check">The checked result with the warnings accepted for it, taken from the Check screen as one value. Null means nothing was checked, and the copy stays off.</param>
/// <param name="RepeatAllowed">The portal's own answer (from the layer's move facts) to whether a repeat into the same layer is allowed. Only read for a copied or verified layer. Not known (null) counts as not allowed.</param>
/// <param name="RepeatReason">The portal's reason when a repeat is not allowed.</param>
public sealed record CopyScreenInputs(string LayerName, MoveState? State, CheckSnapshot? Check, bool Running,
    bool? RepeatAllowed = null, string? RepeatReason = null);

/// <summary>What the buttons do now. A button that is off always comes with the reason, in words.</summary>
public sealed record CopyButtons(bool CanStart, string? WhyNotStart, bool CanStop, bool CanOpenCheck)
{
    public static CopyButtons Off(string why, bool canStop = false) => new(false, why, canStop, true);
}

public static class CopyScreen
{
    /// <summary>
    /// Whether Start copy is on. Every reason to hold back is checked, and the first one is said. The gate comes first: with the
    /// setting off no button reaches a real layer.
    /// </summary>
    public static CopyButtons Buttons(CopyScreenInputs i, MoveGate gate)
    {
        if (!gate.IsOn) return CopyButtons.Off(new MoveNotEnabledException().Message);
        if (i.Running) return CopyButtons.Off("A copy is running.", canStop: true);
        if (i.State is { } s && s != MoveState.Copying && !MoveStates.CanGo(s, MoveState.Copying))
            return CopyButtons.Off(StateWhy(i.LayerName, s));
        if (i.State is MoveState.Copied or MoveState.Verified && i.RepeatAllowed is not true)
            return CopyButtons.Off(i.RepeatReason is { Length: > 0 } r ? r : "This copy cannot be repeated into the same layer. Copy into a new layer instead.");
        if (i.Check is not { } snap) return CopyButtons.Off($"{i.LayerName} has not been checked yet.");
        var check = snap.Result;
        if (check.Stops.FirstOrDefault() is { } stop)
            return CopyButtons.Off($"{stop.Title}. {stop.Fix}".Trim());
        var unread = check.NotChecked.ToList();
        if (unread.Count > 0)
        {
            // Say what was not read, in the layer's own words, so the person can see why without opening the list.
            var what = string.Join("; ", unread.Take(3).Select(u => u.Title.TrimEnd('.')));
            var more = unread.Count > 3 ? $"; and {unread.Count - 3} more" : "";
            // With one thing unread its own reason is said too (for example "Sign in, then press Check again"), since that is what the person can act on.
            var reason = unread.Count == 1 && !string.IsNullOrWhiteSpace(unread[0].Detail) ? " " + unread[0].Detail.Trim() : " Each one is listed above.";
            return CopyButtons.Off($"{i.LayerName} is not ready to copy. The check could not read: {what}{more}.{reason}");
        }
        if (!check.Ready)
            return CopyButtons.Off("The check did not finish, so " + i.LayerName + " is not ready to copy.");
        var unaccepted = snap.WarningsNotAccepted.ToList();
        if (unaccepted.Count > 0)
            return CopyButtons.Off(unaccepted.Count == 1 ? $"Accept the warning first: {unaccepted[0].Finding.Title}." : $"Accept the {unaccepted.Count} warnings first.");
        return new CopyButtons(true, null, false, true);
    }

    private static string StateWhy(string layer, MoveState s) => s switch
    {
        MoveState.Switched => $"{layer} is already switched to GratisGIS. Switch back before copying again.",
        _ => $"{layer} cannot be copied from here ({MoveStates.Words(s)}).",
    };

    private static ScreenMessage PhotoStop(PhotosStoppedException p) => p.BeforeAnythingCopied
        ? new(MessageKind.Error, string.Join(" ", p.Messages), "Nothing was copied. Fix the files and run the move again.")
        : new(MessageKind.Error, string.Join(" ", p.Messages), "The rows are in GratisGIS and the layer is still copying. Fix the files, then start the copy again.");

    /// <summary>Plain words for whatever stopped a run. Never a stack trace, and always says what happened to the data.</summary>
    public static ScreenMessage Explain(Exception ex) => ex switch
    {
        // The copy stopped after the portal layer existed: say what the inner reason is, and that the layer stays for the next try.
        MoveFlowException { InnerException: { } inner } e when Explain(inner) is var m =>
            new(m.Kind, m.Text, (m.NextStep is { Length: > 0 } n ? n + " " : "") + $"The portal layer \"{e.Target.Title}\" stays, and the next try continues into it."),
        SourceExportException e => new(MessageKind.Error, e.Message, "Fix what it says, then start the copy again."),
        MoveTargetException e => new(MessageKind.Error, e.Message, "Nothing was copied. Fix what it says, then start the copy again."),
        MoveNotEnabledException e => new(MessageKind.Info, e.Message),
        MoveSizesException e => new(MessageKind.Error, e.Message, "Free some space, raise the limit, or fix what could not be read, then start the copy again."),
        CopyAlreadyRunningException e => new(MessageKind.Warning, e.Message, "Wait for the other window to finish."),
        CopyNotesFolderException e => new(MessageKind.Error, e.Message, "Fix the folder, then start the copy again."),
        CopyNotesUnreadableException e => new(MessageKind.Error, e.Message, "Nothing was changed."),
        CopyNoRecordException e => new(MessageKind.Warning, e.Message),
        MoveForeignRunException e => new(MessageKind.Warning, e.Message),
        CopyNotAllowedException e => new(MessageKind.Warning, e.Message),
        CopyInterruptedException { InnerException: PhotosStoppedException p } => PhotoStop(p),
        CopyInterruptedException { InnerException: PhotosIncompleteException p } => new(MessageKind.Error, p.Message, "The rows are in GratisGIS and the layer stays in copying. Start the copy again to continue."),
        CopyInterruptedException e when e.CountsDisagree => new(MessageKind.Error, e.Message, "Starting again stops on the same counts. Fix the export, then start the copy again."),
        CopyInterruptedException e => new(MessageKind.Error, e.Message, "Start the copy again. It continues where it stopped."),
        CopyStoppedException e => new(MessageKind.Info, e.Message),
        CopyJobFailedException e => new(MessageKind.Error, e.Message, "Nothing was replaced. Fix what it says and start the copy again."),
        PhotosStoppedException e => PhotoStop(e),
        PhotosIncompleteException e => new(MessageKind.Error, e.Message, "The rows are in GratisGIS and the layer stays in copying. Start the copy again to continue."),
        PortalTooOldException e => new(MessageKind.Error, e.Message, "Ask whoever runs the portal to update it."),
        MoveConflictException e => new(MessageKind.Warning, e.Message, "Refresh the layer and look again."),
        PortalException { TimedOut: true } => new(MessageKind.Warning, "The portal did not answer in time. Your SDE data was not touched.", "Check your connection and try again."),
        PortalException { StatusCode: 401 or 403 } e => new(MessageKind.Error, e.Message, "Sign in again, or ask for the right to change this layer."),
        PortalException e => new(MessageKind.Error, e.Message, "Try again. If it keeps happening, tell whoever runs the portal."),
        OperationCanceledException => new(MessageKind.Info, "Canceled."),
        _ => new(MessageKind.Error, $"Something unexpected stopped the copy: {ex.Message}", "Your SDE data was not changed. Try again, and tell us if it comes back."),
    };
}
