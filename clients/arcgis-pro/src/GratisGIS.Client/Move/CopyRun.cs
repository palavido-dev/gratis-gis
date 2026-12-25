// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Publish;

namespace GratisGIS.Client.Move;

/// <summary>What one run of the copy needs. The file is the export of the source, already made.</summary>
public sealed record CopyRunRequest(string ItemId, string LayerId, string FilePath, string SourceLayerName, string IdColumn)
{
    /// <summary>The run to continue after an interruption: the id the earlier try was given. Null for a fresh run.</summary>
    public string? ResumeRunId { get; init; }
    public string? Note { get; init; }
}

/// <summary>How the run ended. <see cref="Warning"/> is the portal's own text when the data is in but a later step did not finish.</summary>
public sealed record CopyRunResult(string RunId, string JobId, bool WasRepeat, string? Warning);

/// <summary>The copy cannot start from where the layer is. The text says why in plain words and nothing was changed.</summary>
public sealed class CopyNotAllowedException : Exception
{
    public CopyNotAllowedException(string message) : base(message) { }
}

/// <summary>The copy stopped part way. The layer is left in "copying" with this run id, so the next try can continue it.</summary>
public sealed class CopyInterruptedException : Exception
{
    public string RunId { get; }
    public CopyInterruptedException(string runId, string message, Exception? inner = null) : base(message, inner) => RunId = runId;
}

/// <summary>
/// One run of the move's copy, in the order the portal needs: check where the layer is, begin a run with an id of
/// our own, send the exported file (checked by its SHA-256), copy it into the layer as one replace that keeps the
/// source's ids, wait, then record that the copy is done. A repeat after the source changed is the same run again
/// into the same new layer, and the portal allows it only while its own guard says so.
/// </summary>
public sealed class CopyRunner
{
    private readonly MoveApi _move;
    private readonly CopyJobs _jobs;
    private readonly Func<string, IProgress<UploadProgress>?, CancellationToken, Task<StageResult>> _upload;
    private readonly TimeSpan _pollEvery;

    public CopyRunner(MoveApi move, CopyJobs jobs, Func<string, IProgress<UploadProgress>?, CancellationToken, Task<StageResult>> upload, TimeSpan? pollEvery = null)
    {
        _move = move; _jobs = jobs; _upload = upload;
        _pollEvery = pollEvery ?? TimeSpan.FromSeconds(2);
    }

    /// <param name="afterCopy">Runs after the rows are in and before the copy is recorded as done: the photos go here.</param>
    public async Task<CopyRunResult> RunAsync(CopyRunRequest req, IProgress<(double Fraction, string Message)>? progress = null,
        Func<string, CancellationToken, Task>? afterCopy = null, CancellationToken ct = default)
    {
        var state = await _move.GetAsync(req.ItemId, req.LayerId, ct).ConfigureAwait(false);
        var facts = await _move.FactsAsync(req.ItemId, req.LayerId, ct).ConfigureAwait(false);

        string runId;
        var repeat = false;
        if (state.State == MoveState.Copying)
        {
            // An unfinished run: only the one that began it may carry on with it.
            if (string.IsNullOrEmpty(req.ResumeRunId) || req.ResumeRunId != state.RunId)
            {
                var who = state.History.LastOrDefault(h => h.State == MoveState.Copying);
                throw new MoveForeignRunException(who?.ByName, who?.At);
            }
            runId = req.ResumeRunId!;
        }
        else
        {
            if (!MoveStates.CanGo(state.State, MoveState.Copying))
                throw new CopyNotAllowedException($"This layer is {MoveStates.Words(state.State).ToLowerInvariant()}, so it cannot be copied again from here.");
            repeat = state.State is MoveState.Copied or MoveState.Verified;
            if (repeat && facts is not { RepeatAllowed: true })
                throw new CopyNotAllowedException(facts?.RepeatReason is { Length: > 0 } r
                    ? r
                    : "This copy cannot be repeated into the same layer. Copy into a new layer instead.");
            progress?.Report((0, repeat ? "Starting the copy again" : "Starting the copy"));
            (_, runId) = await _move.StartRunAsync(req.ItemId, req.LayerId, state.State, req.Note, ct, repeat ? state.RunId : null).ConfigureAwait(false);
        }

        try
        {
            var upload = new Progress<UploadProgress>(u => progress?.Report((u.TotalBytes > 0 ? 0.4 * u.BytesUploaded / u.TotalBytes : 0, u.Checking ? "Checking the file" : "Sending the file")));
            var staged = await _upload(req.FilePath, upload, ct).ConfigureAwait(false);
            var job = await _jobs.StartAsync(req.ItemId, req.LayerId, staged.StagingId, req.SourceLayerName, req.IdColumn, runId, ct).ConfigureAwait(false);
            var wait = new Progress<(double Fraction, string Message)>(p => progress?.Report((0.4 + 0.5 * p.Fraction, p.Message)));
            job = await _jobs.WaitAsync(job, _pollEvery, wait, ct).ConfigureAwait(false);
            if (afterCopy is not null) await afterCopy(runId, ct).ConfigureAwait(false);
            await _move.StepAsync(req.ItemId, req.LayerId, MoveState.Copied, MoveState.Copying, runId, ct: CancellationToken.None).ConfigureAwait(false);
            progress?.Report((1, "Copied"));
            return new CopyRunResult(runId, job.Id, repeat, job.Warning);
        }
        catch (CopyJobFailedException ex)
        {
            // The portal refused or failed the copy and the layer is as it was. The run stays open so it can be tried again.
            throw new CopyInterruptedException(runId, ex.Message, ex);
        }
        catch (PortalException ex)
        {
            throw new CopyInterruptedException(runId, "The copy stopped before it finished: " + ex.Message, ex);
        }
        // A stop by the person (CopyStoppedException) leaves as it is: its text says how the copy ended.
    }
}
