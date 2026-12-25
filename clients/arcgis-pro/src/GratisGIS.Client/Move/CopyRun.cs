// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Publish;

namespace GratisGIS.Client.Move;

/// <summary>What one run of the copy needs. The file is the export of the source, already made.</summary>
/// <param name="SourceCount">How many rows the export read from the source. The copy is compared with it.</param>
/// <param name="SourcePoint">Where the source stood BEFORE the export read anything (a time, state id or edit date). It is recorded with "copied" so a later catch-up knows where to start. Required.</param>
public sealed record CopyRunRequest(string ItemId, string LayerId, string FilePath, string SourceLayerName, string IdColumn, long SourceCount, string SourcePoint)
{
    public string? Note { get; init; }
}

/// <summary>How the run ended. <see cref="Warning"/> is the portal's own text when the data is in but a later step did not finish.</summary>
public sealed record CopyRunResult(string RunId, string? JobId, bool WasRepeat, string? Warning, long Inserted, bool Resumed);

/// <summary>The copy cannot start from where the layer is. The text says why in plain words and nothing was changed.</summary>
public sealed class CopyNotAllowedException : Exception
{
    public CopyNotAllowedException(string message) : base(message) { }
}

/// <summary>The copy stopped part way, or did not add up. The layer stays in "copying" under <see cref="RunId"/>, which is also saved on this computer, so the next try continues it.</summary>
public sealed class CopyInterruptedException : Exception
{
    public string RunId { get; }
    public CopyInterruptedException(string runId, string message, Exception? inner = null) : base(message, inner) => RunId = runId;
}

/// <summary>
/// One run of the move's copy, in the order the portal needs: check where the layer is, save a run id of our own,
/// begin the run, send the exported file (checked by its SHA-256), copy it as one replace that keeps the source's ids,
/// wait, compare the counts, run the photos step, then record "copied" with the source point. A repeat after the source
/// changed is the same run again into the same new layer, and the portal allows it only while its own guard says so.
/// The file's SHA-256 only proves the staged file is the local file. Whether that file matches the source is the
/// export's job and the verify step's, which the counts here back up.
/// </summary>
public sealed class CopyRunner
{
    private readonly MoveApi _move;
    private readonly CopyJobs _jobs;
    private readonly PortalClient _client;
    private readonly Func<string, IProgress<UploadProgress>?, CancellationToken, Task<StageResult>> _upload;
    private readonly ICopyRunMemory _memory;
    private readonly string _portalKey;
    private readonly TimeSpan _pollEvery;

    public CopyRunner(PortalClient client, MoveApi move, CopyJobs jobs, Func<string, IProgress<UploadProgress>?, CancellationToken, Task<StageResult>> upload,
        ICopyRunMemory memory, string portalKey, TimeSpan? pollEvery = null)
    {
        _client = client; _move = move; _jobs = jobs; _upload = upload; _memory = memory; _portalKey = portalKey;
        _pollEvery = pollEvery ?? TimeSpan.FromSeconds(2);
    }

    /// <summary>What is wrong with the counts, in plain words, or null when they agree. Anything not known is not a match.</summary>
    public static string? CountProblem(long source, long? staged, long? inserted)
    {
        if (staged is { } s && s != source)
            return $"The file holds {s} rows but the source had {source}. Nothing was copied.";
        if (inserted is not { } n)
            return "The portal did not say how many rows it added, so the copy cannot be compared with the source.";
        if (n < source)
            return $"{source - n} of {source} rows are missing from the copy: the portal added {n}. The portal did not say why.";
        if (n > source)
            return $"The copy holds {n - source} more rows than the source's {source}. The portal added {n}.";
        return null;
    }

    /// <param name="afterCopy">Runs after the rows are in and the counts agree, before the copy is recorded as done: the photos go here.</param>
    public async Task<CopyRunResult> RunAsync(CopyRunRequest req, IProgress<(double Fraction, string Message)>? progress = null,
        Func<string, CancellationToken, Task>? afterCopy = null, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(req.SourcePoint))
            throw new ArgumentException("The copy needs the source point, taken before the export read anything.", nameof(req));
        if (req.SourceCount < 0) throw new ArgumentException("The copy needs the source's row count.", nameof(req));

        var key = $"{_portalKey}|{req.ItemId}|{req.LayerId}";
        var saved = _memory.Load(key);
        var state = await _move.GetAsync(req.ItemId, req.LayerId, ct).ConfigureAwait(false);

        SavedRun run;
        bool repeat, resumed = false;
        if (state.State == MoveState.Copying)
        {
            // An unfinished run: only the computer that began it (it saved the id) may carry on with it.
            if (saved is null || saved.RunId != state.RunId)
            {
                var who = state.History.LastOrDefault(h => h.State == MoveState.Copying);
                throw new MoveForeignRunException(who?.ByName, who?.At);
            }
            run = saved; repeat = saved.IsRepeat; resumed = true;
        }
        else
        {
            if (saved is not null && state.RunId == saved.RunId && state.State is MoveState.Copied or MoveState.Verified)
            {
                // The copy was recorded and the add-in died before it let go of its notes.
                _memory.Clear(key);
                return new CopyRunResult(saved.RunId, saved.JobId, saved.IsRepeat, null, saved.StagedCount ?? req.SourceCount, true);
            }
            if (saved is not null) _memory.Clear(key); // an earlier try that never began its run
            var facts = await _move.FactsAsync(req.ItemId, req.LayerId, ct).ConfigureAwait(false);
            if (!MoveStates.CanGo(state.State, MoveState.Copying))
                throw new CopyNotAllowedException($"This layer is {MoveStates.Words(state.State).ToLowerInvariant()}, so it cannot be copied again from here.");
            repeat = state.State is MoveState.Copied or MoveState.Verified;
            if (repeat && facts is not { RepeatAllowed: true })
                throw new CopyNotAllowedException(facts?.RepeatReason is { Length: > 0 } r
                    ? r
                    : "This copy cannot be repeated into the same layer. Copy into a new layer instead.");
            progress?.Report((0, repeat ? "Starting the copy again" : "Starting the copy"));
            // The id is saved before the request that uses it.
            run = new SavedRun(Guid.NewGuid().ToString(), repeat, repeat ? state.RunId : null);
            _memory.Save(key, run);
            try
            {
                await _move.StartRunAsync(req.ItemId, req.LayerId, state.State, req.Note, ct, repeat ? state.RunId : null, run.RunId).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is MoveForeignRunException or MoveConflictException or PortalTooOldException)
            {
                _memory.Clear(key); // the portal said no: nothing began
                throw;
            }
            catch (Exception ex)
            {
                throw new CopyInterruptedException(run.RunId, "The copy could not be started: " + Plain(ex), ex);
            }
        }

        try
        {
            return await ContinueAsync(req, key, run, repeat, resumed, progress, afterCopy, ct).ConfigureAwait(false);
        }
        catch (CopyInterruptedException) { throw; }
        catch (Exception ex) { throw new CopyInterruptedException(run.RunId, Plain(ex), ex); }
    }

    private async Task<CopyRunResult> ContinueAsync(CopyRunRequest req, string key, SavedRun run, bool repeat, bool resumed,
        IProgress<(double Fraction, string Message)>? progress, Func<string, CancellationToken, Task>? afterCopy, CancellationToken ct)
    {
        // A copy this run already made (queued, running or finished) is picked up, never made twice.
        ImportJob? job = null;
        try
        {
            var made = await PublishApi.ListRunJobsAsync(_client, req.ItemId, req.LayerId, run.RunId, ct).ConfigureAwait(false);
            job = made.FirstOrDefault(j => j.Status == "succeeded") ?? made.FirstOrDefault();
        }
        catch (PortalException ex) when (ex.StatusCode is 404 or 400) { /* an older portal has no run listing: the saved job id below is the next best */ }
        if (job is null && run.JobId is not null)
        {
            try { job = await PublishApi.GetJobAsync(_client, run.JobId, ct).ConfigureAwait(false); if (job.Status is "failed" or "cancelled") job = null; }
            catch (PortalException ex) when (ex.StatusCode == 404) { job = null; }
        }

        if (job is null)
        {
            var reuse = run.StagingId is not null && run.StagedCount == req.SourceCount;
            if (!reuse) run = await StageAsync(req, key, run, progress, ct).ConfigureAwait(false);
            try { job = await _jobs.StartAsync(req.ItemId, req.LayerId, run.StagingId!, req.SourceLayerName, req.IdColumn, run.RunId, ct).ConfigureAwait(false); }
            catch (PortalException ex) when (reuse && ex.StatusCode is 400 or 404 or 410)
            {
                // The saved file is gone from the portal (it keeps staged files for a while only): send it again.
                run = await StageAsync(req, key, run with { StagingId = null, StagedCount = null }, progress, ct).ConfigureAwait(false);
                job = await _jobs.StartAsync(req.ItemId, req.LayerId, run.StagingId!, req.SourceLayerName, req.IdColumn, run.RunId, ct).ConfigureAwait(false);
            }
            run = run with { JobId = job.Id };
            _memory.Save(key, run);
        }

        var wait = new Progress<(double Fraction, string Message)>(p => progress?.Report((0.4 + 0.5 * p.Fraction, p.Message)));
        job = await _jobs.WaitAsync(job, _pollEvery, wait, ct).ConfigureAwait(false);

        // The counts must agree before anything is recorded. If not, the layer stays in copying.
        if (CountProblem(req.SourceCount, run.StagedCount, job.InsertedFeatures) is { } problem)
            throw new CopyInterruptedException(run.RunId, problem);

        if (afterCopy is not null) await afterCopy(run.RunId, ct).ConfigureAwait(false);
        await _move.StepAsync(req.ItemId, req.LayerId, MoveState.Copied, MoveState.Copying, run.RunId, sourcePoint: req.SourcePoint, ct: CancellationToken.None).ConfigureAwait(false);
        _memory.Clear(key);
        progress?.Report((1, "Copied"));
        return new CopyRunResult(run.RunId, job.Id, repeat, job.Warning, job.InsertedFeatures ?? 0, resumed);
    }

    private async Task<SavedRun> StageAsync(CopyRunRequest req, string key, SavedRun run, IProgress<(double Fraction, string Message)>? progress, CancellationToken ct)
    {
        var up = new Progress<UploadProgress>(u => progress?.Report((u.TotalBytes > 0 ? 0.4 * u.BytesUploaded / u.TotalBytes : 0, u.Checking ? "Checking the file" : "Sending the file")));
        var staged = await _upload(req.FilePath, up, ct).ConfigureAwait(false);
        var layer = staged.Layers.FirstOrDefault(l => string.Equals(l.Name, req.SourceLayerName, StringComparison.Ordinal));
        if (layer is null)
            throw new CopyInterruptedException(run.RunId, $"The file has no layer named {req.SourceLayerName}, so nothing was copied.");
        run = run with { StagingId = staged.StagingId, StagedCount = layer.FeatureCount };
        _memory.Save(key, run);
        // Checked before the replace, so a short file never reaches the layer.
        if (layer.FeatureCount != req.SourceCount)
            throw new CopyInterruptedException(run.RunId, CountProblem(req.SourceCount, layer.FeatureCount, null)!);
        return run;
    }

    private static string Plain(Exception ex) => ex switch
    {
        CopyStoppedException s => s.Message,
        OperationCanceledException => "The copy was stopped before it finished.",
        CopyJobFailedException f => f.Message,
        PortalException p => "The copy stopped before it finished: " + p.Message,
        _ => ex.Message,
    };
}
