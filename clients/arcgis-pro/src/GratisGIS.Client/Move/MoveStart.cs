// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>The copy was refused before anything was read, sent or recorded, because a size is short or was not read.</summary>
public sealed class MoveSizesException : Exception
{
    public IReadOnlyList<SizeFinding> Stops { get; }
    public MoveSizesException(IReadOnlyList<SizeFinding> stops)
        : base(string.Join(" ", stops.Select(s => s.Message)) + " Nothing was copied and nothing in your source was changed.") => Stops = stops;
}

/// <summary>
/// The one way a copy starts. In this order: the gate, the Copy screen's own rules (checked, ready, warnings accepted, state allows it), then the sizes
/// (<see cref="MoveSizes.Check"/>: free disk, the organization's storage, the upload limit, each read or else a stop), then the caller's own check
/// (the photo preflight), and only then the runner, whose
/// own first step is the portal's state. Any refusal happens before the file is read, sent or recorded. The source is never written to: nothing here
/// takes a connection to it, and the runner only reads the exported file.
/// </summary>
public static class MoveStart
{
    /// <summary>The runner's "before anything" hook: reads every size and stops on any stop. A size that cannot be read is a stop (see <see cref="MoveSizes"/>).</summary>
    public static Func<CancellationToken, Task> SizeGate(Func<CancellationToken, Task<SizeFacts>> readSizes) => async ct =>
    {
        SizeFacts facts;
        try { facts = await readSizes(ct).ConfigureAwait(false); }
        catch (OperationCanceledException) { throw; }
        // A read that fails is the same as a size not read: the move does not start.
        catch (Exception) { facts = new SizeFacts(null, null, null, null, QuotaFacts.Unread); }
        var stops = MoveSizes.Check(facts).Where(x => x.Stops).ToList();
        if (stops.Count > 0) throw new MoveSizesException(stops);
    };

    /// <param name="beforeCopy">Another check to run after the sizes and before anything is read or sent (the photo preflight goes here). Throwing stops the move with nothing changed.</param>
    public static async Task<CopyRunResult> StartAsync(MoveGate gate, CopyRunner runner, CopyScreenInputs screen, CopyRunRequest request,
        Func<CancellationToken, Task<SizeFacts>> readSizes, IProgress<(double Fraction, string Message)>? progress = null,
        Func<string, string, CancellationToken, Task>? afterCopy = null, CancellationToken ct = default,
        Func<CancellationToken, Task>? beforeCopy = null)
    {
        ArgumentNullException.ThrowIfNull(gate);
        gate.Require();
        var buttons = CopyScreen.Buttons(screen, gate);
        if (!buttons.CanStart) throw new CopyNotAllowedException(buttons.WhyNotStart ?? "The copy cannot start.");
        var sizes = SizeGate(readSizes);
        return await runner.RunAsync(request, progress, afterCopy, ct, async c =>
        {
            await sizes(c).ConfigureAwait(false);
            if (beforeCopy is not null) await beforeCopy(c).ConfigureAwait(false);
        }).ConfigureAwait(false);
    }
}
