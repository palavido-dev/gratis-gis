// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

// ====================================================================================================
// Runs a switch or a switch back. The plan only describes the steps; the rules that keep people safe are
// enforced here as well, so a screen that skips the plan cannot skip them. The actual work (saving the old
// connection, the repoint, the export) is done by the delegates the Pro add-in supplies.
// ====================================================================================================

/// <summary>A switch or switch back that was refused. The message is plain words for the person.</summary>
public sealed class SwitchRefusedException(string message) : Exception(message);

/// <summary>What the Pro add-in does for the executor. Each action returns true only when it really finished.</summary>
public sealed record SwitchActions(
    Func<CancellationToken, Task> SaveOldConnection,
    /// <summary>Reads the saved old connection back from where it was saved, and says whether it matches what was saved.</summary>
    Func<CancellationToken, Task<bool>> ReadBackOldConnection,
    Func<CancellationToken, Task> Repoint,
    Func<CancellationToken, Task> RecordSwitched,
    /// <summary>Exports the changes made in GratisGIS since the move to a file geodatabase. True when the file was written and can be opened.</summary>
    Func<CancellationToken, Task<bool>> ExportChanges);

public static class SwitchExecutor
{
    /// <summary>
    /// Switch to the GratisGIS copy. The old connection is saved and read back first; the repoint and every later step
    /// run only after that, and a connection that cannot be read back stops the switch before anything changes.
    /// </summary>
    public static async Task RunSwitchAsync(SwitchPlan plan, SwitchActions actions, CancellationToken ct = default)
    {
        if (!plan.Allowed) throw new SwitchRefusedException(plan.Blocks.Count > 0 ? plan.Blocks[0] : plan.Summary);
        await actions.SaveOldConnection(ct).ConfigureAwait(false);
        if (!await actions.ReadBackOldConnection(ct).ConfigureAwait(false))
            throw new SwitchRefusedException("The layer's old connection could not be saved and read back, so nothing was changed. Try again.");
        await actions.Repoint(ct).ConfigureAwait(false);
        await actions.RecordSwitched(ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Switch back to SDE. The executor decides for itself from the edit counts: unless the counts are known and show no
    /// edits, the changes are exported first and the typed phrase must match. It never takes the plan's word for it.
    /// </summary>
    public static async Task RunSwitchBackAsync(SwitchPlan plan, EditsSinceMove edits, string? typed, SwitchActions actions, CancellationToken ct = default)
    {
        if (!plan.Allowed) throw new SwitchRefusedException(plan.Blocks.Count > 0 ? plan.Blocks[0] : plan.Summary);
        var needsExport = !edits.IsNone;
        if (needsExport && !string.Equals((typed ?? "").Trim(), SwitchPlans.SwitchBackPhrase, StringComparison.OrdinalIgnoreCase))
            throw new SwitchRefusedException($"Type {SwitchPlans.SwitchBackPhrase} to confirm. Nothing was changed.");
        if (needsExport && !await actions.ExportChanges(ct).ConfigureAwait(false))
            throw new SwitchRefusedException("The changes made in GratisGIS could not be exported, so the layer was not switched back. Nothing was changed.");
        await actions.Repoint(ct).ConfigureAwait(false);
        await actions.RecordSwitched(ct).ConfigureAwait(false);
    }
}
