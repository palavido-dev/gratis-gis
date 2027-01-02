// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>The move stopped after the portal layer existed. The layer stays on the portal (it may be empty, copying or hold rows) and the next try continues into it (pass it as <c>existing</c>); the copy's own state check on the portal decides what is allowed.</summary>
public sealed class MoveFlowException : Exception
{
    public MoveTargetLayer Target { get; }
    public MoveFlowException(MoveTargetLayer target, Exception inner) : base(inner.Message, inner) => Target = target;
}

/// <param name="Target">The portal layer the rows went into.</param>
/// <param name="Copy">How the copy ended.</param>
public sealed record MoveFlowResult(MoveTargetLayer Target, CopyRunResult Copy, long Rows, IReadOnlyList<string> TargetNotes);

/// <summary>
/// The Pro-side steps of one move's copy, in order, with every refusal placed before the first thing is made: the gate, then the Copy screen's own
/// rules (checked, ready, warnings accepted), then the caller's pre-check (sizes against an estimate). Only then the schema export, the empty portal layer, the full export and the copy. The copy itself
/// starts only through <see cref="MoveStart"/> (the caller's <c>start</c> calls it), which checks the gate, the screen and the sizes again.
/// The export folders are removed on every way out, and a failure after the portal layer was made carries that layer.
/// </summary>
public static class MoveFlow
{
    public static async Task<MoveFlowResult> RunAsync(
        MoveGate gate, CopyScreenInputs screen,
        Func<CancellationToken, Task<SourceExportResult>> exportSchema,
        Func<SourceExportResult, CancellationToken, Task<MoveTargetLayer>> createTarget,
        Func<CancellationToken, Task<SourceExportResult>> exportAll,
        Func<MoveTargetLayer, SourceExportResult, CancellationToken, Task<CopyRunResult>> start,
        MoveTargetLayer? existing = null, CancellationToken ct = default,
        Func<CancellationToken, Task>? preCheck = null)
    {
        ArgumentNullException.ThrowIfNull(gate);
        gate.Require();
        var buttons = CopyScreen.Buttons(screen, gate);
        if (!buttons.CanStart) throw new CopyNotAllowedException(buttons.WhyNotStart ?? "The copy cannot start.");

        // A check that can refuse on sizes known before anything is exported (the free space, the storage left, the upload limit against an estimate).
        if (preCheck is not null) await preCheck(ct).ConfigureAwait(false);

        var target = existing;
        IReadOnlyList<string> notes = Array.Empty<string>();
        if (target is null)
        {
            var schema = await exportSchema(ct).ConfigureAwait(false);
            try { target = await createTarget(schema, ct).ConfigureAwait(false); notes = target.Notes; }
            finally { SourceExport.Clean(schema.WorkFolder); }
        }

        SourceExportResult? all = null;
        try
        {
            all = await exportAll(ct).ConfigureAwait(false);
            var copy = await start(target, all, ct).ConfigureAwait(false);
            return new MoveFlowResult(target, copy, all.Rows, notes);
        }
        catch (OperationCanceledException) { throw new MoveFlowException(target, new OperationCanceledException("The move was cancelled. The portal layer stays and the next try continues into it.")); }
        catch (MoveFlowException) { throw; }
        catch (Exception ex) { throw new MoveFlowException(target, ex); }
        finally { if (all is not null) SourceExport.Clean(all.WorkFolder); }
    }
}
