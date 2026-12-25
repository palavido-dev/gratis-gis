// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

// ====================================================================================================
// Runs a switch or a switch back. The plan only describes the steps; the rules that keep people safe are
// enforced here as well, so a screen that skips the plan cannot skip them. The actual work (saving the old
// connection, the repoint, the export) is done by the delegates the Pro add-in supplies.
// ====================================================================================================

/// <summary>A switch or switch back that was refused before anything changed. The message is plain words for the person.</summary>
public sealed class SwitchRefusedException(string message) : Exception(message);

/// <summary>Where the map layer is left when a switch or switch back fails after the repoint started.</summary>
public enum WhereThingsStand
{
    /// <summary>The layer points where it did before. The portal record is as it was.</summary>
    Unchanged,
    /// <summary>The repoint was undone after a failure. The layer points where it did before.</summary>
    RestoredToOriginal,
    /// <summary>The repoint could not be undone: the layer points at the new source but the portal does not say so.</summary>
    LeftOnNewSource,
    /// <summary>The portal did not say whether it recorded the move, so the layer was left as it is. Retry starts by asking the portal again.</summary>
    PortalUnknown,
}

/// <summary>What the portal says the layer's state is, asked after a record step that failed or timed out.</summary>
public enum PortalSwitchState { AtTarget, NotAtTarget, Unknown }

/// <summary>A switch or switch back failed after the repoint started. <see cref="Stands"/> says plainly where things are left.</summary>
public sealed class SwitchFailedException(string message, WhereThingsStand stands, Exception? inner = null) : Exception(message, inner)
{
    public WhereThingsStand Stands { get; } = stands;
}

/// <summary>What an export of the changes made in GratisGIS wrote: the finished file and how many of each change it holds.</summary>
public sealed record ExportResult(string Path, long Edited, long Added, long Deleted);

/// <summary>What the Pro add-in does for the executor.</summary>
public sealed record SwitchActions(
    Func<CancellationToken, Task> SaveOldConnection,
    /// <summary>Reads the saved old connection back from where it was saved, and says whether it matches what was saved.</summary>
    Func<CancellationToken, Task<bool>> ReadBackOldConnection,
    /// <summary>Asks the portal right now whether the layer is still in the state the move needs: verified for a switch, switched for a switch back.</summary>
    Func<CancellationToken, Task<bool>> PortalStateStillAllows,
    Func<CancellationToken, Task> Repoint,
    /// <summary>Points the layer back where it was before the repoint. Must be safe to call when the repoint only half finished.</summary>
    Func<CancellationToken, Task> RepointBack,
    Func<CancellationToken, Task> RecordSwitched,
    /// <summary>
    /// Asks the portal what it really holds now. <c>target</c> is <see cref="MoveState.Switched"/> for a switch and <see cref="MoveState.SwitchedBack"/> for a switch back.
    /// AtTarget only when the layer's latest step on the portal is that state AND it was this person's own step of this run, so someone else's switch never counts as ours.
    /// NotAtTarget when the portal answered and it is not. Anything else, including an error, counts as no answer.
    /// </summary>
    Func<MoveState, CancellationToken, Task<PortalSwitchState>> AskPortalState,
    /// <summary>Says where the map layer points right now: true when it points at the new source (GratisGIS for a switch, SDE for a switch back).</summary>
    Func<CancellationToken, Task<bool>> LayerPointsAtNewSource,
    /// <summary>Exports the changes made in GratisGIS since the move. The file is written under a temporary name and renamed when complete (see <see cref="ExportFile"/>).</summary>
    Func<CancellationToken, Task<ExportResult?>> ExportChanges,
    /// <summary>
    /// Sets the plan's definition query on this map's layer after the repoint. Needed only when the plan has one to carry over. If it fails, the switch is
    /// undone at once (the portal is not asked: nothing was recorded), and <c>RepointBack</c> must restore the old connection together with its own definition query.
    /// </summary>
    Func<string, CancellationToken, Task>? ApplyDefinitionQuery = null);

public static class SwitchExecutor
{
    /// <summary>How many times the portal is asked what it holds, and how long to wait between asks. Tests set the wait to zero.</summary>
    public static int AskAttempts { get; set; } = 4;
    public static TimeSpan AskWait { get; set; } = TimeSpan.FromSeconds(2);

    /// <summary>
    /// Switch to the GratisGIS copy. The old connection is saved and read back first, and the portal is asked again right
    /// before the repoint. From the repoint on the work cannot be cancelled. If a later step fails, the layer is pointed back
    /// and the person is told where things stand, including when that undo fails too.
    /// </summary>
    public static async Task RunSwitchAsync(SwitchPlan plan, SwitchActions actions, CancellationToken ct = default)
    {
        Require(plan, SwitchDirection.Switch);
        if (plan.ApplyWhere is not null && actions.ApplyDefinitionQuery is null)
            throw new SwitchRefusedException("The layer has a definition query and this add-in cannot set it on the GratisGIS layer, so nothing was changed.");
        await actions.SaveOldConnection(ct).ConfigureAwait(false);
        if (!await actions.ReadBackOldConnection(ct).ConfigureAwait(false))
            throw new SwitchRefusedException("The layer's old connection could not be saved and read back, so nothing was changed. Try again.");
        await RepointAndRecordAsync(actions, "GratisGIS", "the old connection", "verified", MoveState.Switched, plan.ApplyWhere, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Switch back to SDE. The executor asks for the typed phrase and the export when the plan asks for them or when the counts it is
    /// given are not known to be zero. Either source saying "edits" or "unknown" is enough. The export must be a finished file whose counts
    /// match the known edits.
    /// </summary>
    public static async Task RunSwitchBackAsync(SwitchPlan plan, EditsSinceMove edits, string? typed, SwitchActions actions, CancellationToken ct = default)
    {
        Require(plan, SwitchDirection.SwitchBack);
        var needsExport = plan.ExportChangesFirst || plan.TypedConfirmationPhrase is not null || !edits.IsNone;
        if (needsExport)
        {
            if (!string.Equals((typed ?? "").Trim(), SwitchPlans.SwitchBackPhrase, StringComparison.OrdinalIgnoreCase))
                throw new SwitchRefusedException($"Type {SwitchPlans.SwitchBackPhrase} to confirm. Nothing was changed.");
            var export = await actions.ExportChanges(ct).ConfigureAwait(false);
            CheckExport(export, edits);
        }
        await RepointAndRecordAsync(actions, "SDE", "the GratisGIS copy", "switched", MoveState.SwitchedBack, null, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Retry after "portal unknown": starts by asking the portal. At the target state it is done; not there, the record is tried again (and the
    /// layer is pointed back if that fails and the portal confirms it is not there); still no answer, the same "portal unknown" comes back.
    /// </summary>
    public static async Task RetryAfterPortalUnknownAsync(SwitchPlan plan, SwitchActions actions)
    {
        var none = CancellationToken.None;
        var (newSource, oldSource) = plan.Direction == SwitchDirection.Switch ? ("GratisGIS", "the old connection") : ("SDE", "the GratisGIS copy");
        var target = plan.Direction == SwitchDirection.Switch ? MoveState.Switched : MoveState.SwitchedBack;
        // The person may have pointed the layer back by hand since the failure. Recording a move the map no longer shows would split them.
        bool points;
        try { points = await actions.LayerPointsAtNewSource(none).ConfigureAwait(false); }
        catch (Exception) { points = false; }
        if (!points)
        {
            // After a lost reply the portal may already hold the move, so "nothing was recorded" is only said when the portal confirms it.
            var held = await AskAsync(actions, target).ConfigureAwait(false);
            throw new SwitchRefusedException(held switch
            {
                PortalSwitchState.AtTarget =>
                    $"The layer in this map no longer points at {newSource}, but the portal says the move was recorded. Switch the layer again, or switch it back, so the map and the portal agree.",
                PortalSwitchState.NotAtTarget =>
                    $"The layer in this map no longer points at {newSource}, so the retry was not made and nothing was recorded. Switch again if you still want to.",
                _ =>
                    $"The layer in this map no longer points at {newSource}, and the portal did not say whether it recorded the move. The retry was not made. Check the layer in the portal before switching again.",
            });
        }
        var state = await AskAsync(actions, target).ConfigureAwait(false);
        if (state == PortalSwitchState.AtTarget) return;
        if (state == PortalSwitchState.Unknown)
            throw new SwitchFailedException(
                $"The portal still did not answer, so it is not known whether it recorded the move. The layer in this map points at {newSource}. Retry again when the portal is reachable.",
                WhereThingsStand.PortalUnknown);
        try { await actions.RecordSwitched(none).ConfigureAwait(false); }
        catch (Exception ex)
        {
            var after = await AskAsync(actions, target).ConfigureAwait(false);
            if (after == PortalSwitchState.AtTarget) return;
            if (after == PortalSwitchState.Unknown)
                throw new SwitchFailedException($"The portal did not say whether it recorded the move ({ex.Message}). Nothing was undone. Retry asks the portal again first.", WhereThingsStand.PortalUnknown, ex);
            try { await actions.RepointBack(none).ConfigureAwait(false); }
            catch (Exception undo)
            {
                throw new SwitchFailedException(
                    $"The layer in this map points at {newSource}, but the portal does not say so, and pointing it back at {oldSource} failed too ({undo.Message}). Open the layer's data source in Pro and point it at {oldSource} yourself.",
                    WhereThingsStand.LeftOnNewSource, ex);
            }
            throw new SwitchFailedException($"The switch did not finish ({ex.Message}), so the layer was pointed back at {oldSource}. Nothing else changed.", WhereThingsStand.RestoredToOriginal, ex);
        }
    }

    /// <summary>Asks the portal what it holds, a few times. An answer that is not an answer (an error, a timeout) counts as Unknown after the last try.</summary>
    private static async Task<PortalSwitchState> AskAsync(SwitchActions actions, MoveState target)
    {
        for (var i = 0; i < Math.Max(1, AskAttempts); i++)
        {
            if (i > 0 && AskWait > TimeSpan.Zero) await Task.Delay(AskWait).ConfigureAwait(false);
            try
            {
                var s = await actions.AskPortalState(target, CancellationToken.None).ConfigureAwait(false);
                if (s != PortalSwitchState.Unknown) return s;
            }
            catch (Exception) { } // any error from the hook is "no answer", so the report of where things stand is never lost
        }
        return PortalSwitchState.Unknown;
    }

    private static void Require(SwitchPlan plan, SwitchDirection direction)
    {
        if (plan.Direction != direction)
            throw new SwitchRefusedException(direction == SwitchDirection.Switch
                ? "That plan is for switching back, not for switching. Nothing was changed."
                : "That plan is for switching, not for switching back. Nothing was changed.");
        if (!plan.Allowed) throw new SwitchRefusedException(plan.Blocks.Count > 0 ? plan.Blocks[0] : plan.Summary);
    }

    private static void CheckExport(ExportResult? export, EditsSinceMove edits)
    {
        if (export is null || string.IsNullOrWhiteSpace(export.Path))
            throw new SwitchRefusedException("The changes made in GratisGIS could not be exported, so the layer was not switched back. Nothing was changed.");
        // When the counts say zero but the plan asked for the export, the two sources disagree: the export is made and kept, and nothing is compared to a zero that may be wrong.
        if (edits.Known && !edits.IsNone && (export.Edited != edits.Edited || export.Added != edits.Added || export.Deleted != edits.Deleted))
            throw new SwitchRefusedException(
                $"The export holds {export.Edited:N0} edits, {export.Added:N0} added and {export.Deleted:N0} deleted features, but the portal counted {edits.Edited:N0}, {edits.Added:N0} and {edits.Deleted:N0}. "
                + "The layer was not switched back. Nothing was changed.");
    }

    private static async Task RepointAndRecordAsync(SwitchActions actions, string newSource, string oldSource, string requiredState, MoveState target, string? where, CancellationToken ct)
    {
        // The last chance to stop: ask the portal again, and honour a cancel. From here on nothing cancels the work.
        ct.ThrowIfCancellationRequested();
        if (!await actions.PortalStateStillAllows(ct).ConfigureAwait(false))
            throw new SwitchRefusedException($"The portal no longer says this layer is {requiredState}, so nothing was changed. Refresh and look again.");
        ct.ThrowIfCancellationRequested();
        var none = CancellationToken.None;
        var repointDone = false;
        var recordAttempted = false;
        try
        {
            await actions.Repoint(none).ConfigureAwait(false);
            repointDone = true;
            if (where is not null) await actions.ApplyDefinitionQuery!(where, none).ConfigureAwait(false);
            recordAttempted = true;
            await actions.RecordSwitched(none).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            // A record that failed or timed out may still have been written. Ask before undoing anything.
            // Only a record that was tried can have reached the portal. A step before it (the repoint, the query) failing means nothing was recorded by this run, whatever the portal says about someone else's.
            var after = repointDone && recordAttempted ? await AskAsync(actions, target).ConfigureAwait(false) : PortalSwitchState.NotAtTarget;
            if (after == PortalSwitchState.AtTarget) return; // the portal has it: the lost reply does not matter
            if (after == PortalSwitchState.Unknown)
                throw new SwitchFailedException(
                    $"The layer in this map now points at {newSource}, but the portal did not say whether it recorded the move ({ex.Message}). Nothing was undone. Retry asks the portal again first.",
                    WhereThingsStand.PortalUnknown, ex);
            try
            {
                await actions.RepointBack(none).ConfigureAwait(false);
            }
            catch (Exception undo)
            {
                throw new SwitchFailedException(
                    $"The layer in this map points at {newSource}, but the portal does not say so, and pointing it back at {oldSource} failed too ({undo.Message}). "
                    + $"Open the layer's data source in Pro and point it at {oldSource} yourself, or switch again once the portal is reachable. Your data was not changed.",
                    WhereThingsStand.LeftOnNewSource, ex);
            }
            throw new SwitchFailedException(
                $"The switch did not finish ({ex.Message}), so the layer was pointed back at {oldSource}. Nothing else changed.",
                WhereThingsStand.RestoredToOriginal, ex);
        }
    }
}

/// <summary>Writes an export so a half written file is never mistaken for a finished one.</summary>
public static class ExportFile
{
    /// <summary>
    /// Runs <paramref name="write"/> against a temporary name next to the final path and renames the file when it is complete. An existing
    /// file at the final path is never overwritten. A failed write removes the temporary file and leaves nothing under the final name.
    /// </summary>
    public static async Task<string> WriteAtomicallyAsync(string finalPath, Func<string, Task> write)
    {
        if (File.Exists(finalPath) || Directory.Exists(finalPath))
            throw new IOException($"{Path.GetFileName(finalPath)} already exists, so the export was not written over it.");
        var temp = finalPath + ".partial-" + Guid.NewGuid().ToString("N")[..8];
        try
        {
            await write(temp).ConfigureAwait(false);
            if (!File.Exists(temp) && !Directory.Exists(temp))
                throw new IOException("The export wrote nothing.");
            if (Directory.Exists(temp)) Directory.Move(temp, finalPath);
            else File.Move(temp, finalPath);
            return finalPath;
        }
        catch
        {
            try { if (File.Exists(temp)) File.Delete(temp); else if (Directory.Exists(temp)) Directory.Delete(temp, true); } catch (IOException) { } catch (UnauthorizedAccessException) { }
            throw;
        }
    }
}
