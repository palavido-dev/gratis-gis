// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Publish;

namespace GratisGIS.Client.Move;

/// <summary>What one run of the copy needs. The file is the export of the source, already made.</summary>
/// <param name="SourceCount">How many rows the export read from the source. The copy is compared with it.</param>
/// <param name="SourcePoint">Where the source stood BEFORE the export read anything (a time, state id or edit date). It is recorded with "copied" so a later catch-up knows where to start. Required.</param>
public sealed record CopyRunRequest(string ItemId, string LayerId, string FilePath, string SourceLayerName, string IdColumn, long SourceCount, string SourcePoint)
{
    public string? Note { get; init; }
    /// <summary>Begin the copy again inside the same run: earlier jobs and staged files of the run are left alone and a new one is made from this export. For after a count mismatch, or a new export.</summary>
    public bool StartOver { get; init; }
    /// <summary>The export's SHA-256 (64 lowercase hex digits) when the caller already has it. Otherwise the runner reads the file.</summary>
    public string? FileSha256 { get; init; }
}

/// <summary>How the run ended. <see cref="Warning"/> is the portal's own text when the data is in but a later step did not finish.</summary>
/// <param name="ContinuedEarlierExport">True when the run was continued on the export it began with: the recorded source point and count are the earlier ones, not the request's.</param>
public sealed record CopyRunResult(string RunId, string? JobId, bool WasRepeat, string? Warning, long Inserted, bool Resumed, bool ContinuedEarlierExport = false);

/// <summary>The layer is in "copying" and this computer has no record of that run. It may be this person's own, from a lost file, or someone else's.</summary>
public sealed class CopyNoRecordException : Exception
{
    public string? ByName { get; }
    public string? At { get; }
    public CopyNoRecordException(string? byName, string? at) : base(MessageFor(byName, at)) { ByName = byName; At = at; }
    private static string MessageFor(string? by, string? at) =>
        "A copy was started earlier and this computer has no record of it" + (by is { Length: > 0 } ? $" (started by {by}" + (at is { Length: > 0 } ? $" at {at})" : ")") : at is { Length: > 0 } ? $" (started at {at})" : "")
        + ". Nothing was changed. If it is yours, take it over; if not, ask who started it.";
}

/// <summary>The copy cannot start from where the layer is. The text says why in plain words and nothing was changed.</summary>
public sealed class CopyNotAllowedException : Exception
{
    public CopyNotAllowedException(string message) : base(message) { }
}

/// <summary>The copy stopped part way, or did not add up. The layer stays in "copying" under <see cref="RunId"/>, which is also saved on this computer, so the next try continues it.</summary>
public sealed class CopyInterruptedException : Exception
{
    public string RunId { get; }
    /// <summary>True when the copy stopped because its counts did not match. Trying again adopts the same finished job and stops on the same counts until the export changes.</summary>
    public bool CountsDisagree { get; init; }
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
    private readonly string _userKey;
    private readonly TimeSpan _pollEvery;

    /// <param name="userId">The portal account's id. Two accounts on one Windows profile never share a run.</param>
    public CopyRunner(PortalClient client, MoveApi move, CopyJobs jobs, Func<string, IProgress<UploadProgress>?, CancellationToken, Task<StageResult>> upload,
        ICopyRunMemory memory, string userId, TimeSpan? pollEvery = null)
    {
        _client = client; _move = move; _jobs = jobs; _upload = upload; _memory = memory;
        _userKey = NormalizePortal(client.PortalUrl) + "|" + userId;
        _pollEvery = pollEvery ?? TimeSpan.FromSeconds(2);
    }

    /// <summary>The portal's address in one spelling: scheme and host in lower case, no trailing slash. A different spelling of the same portal must not read as another portal.</summary>
    public static string NormalizePortal(string url)
    {
        var u = new Uri(url.Trim(), UriKind.Absolute);
        return (u.Scheme + "://" + u.Authority + u.AbsolutePath.TrimEnd('/')).ToLowerInvariant();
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

    /// <param name="beforeCopy">Runs first, before anything is read, sent or recorded. Throwing stops the move with nothing changed.</param>
    /// <param name="afterCopy">Runs after the rows are in and the counts agree, before the copy is recorded as done: the photos go here. It gets the run id and the copy job's id, which every file of the copy is tagged with.</param>
    /// <summary>Internal on purpose: the add-in starts a copy only through <see cref="MoveStart"/>, so the gate, the screen's rules and the size checks cannot be skipped. The compiler enforces it.</summary>
    internal async Task<CopyRunResult> RunAsync(CopyRunRequest req, IProgress<(double Fraction, string Message)>? progress = null,
        Func<string, string, CancellationToken, Task>? afterCopy = null, CancellationToken ct = default,
        Func<CancellationToken, Task>? beforeCopy = null)
    {
        progress = SafeProgress<(double Fraction, string Message)>.Wrap(progress);
        if (string.IsNullOrWhiteSpace(req.SourcePoint))
            throw new ArgumentException("The copy needs the source point, taken before the export read anything.", nameof(req));
        if (req.SourceCount < 0) throw new ArgumentException("The copy needs the source's row count.", nameof(req));

        // Whatever can be known to stop the move is checked before anything is read, sent or recorded (a file the portal would refuse, for one).
        if (beforeCopy is not null) await beforeCopy(ct).ConfigureAwait(false);

        var key = $"{_userKey}|{req.ItemId}|{req.LayerId}";
        // One holder per layer for the whole run, across windows.
        using var held = _memory.TryLock(key) ?? throw new CopyAlreadyRunningException();
        var saved = _memory.Load(key); // throws when the notes are there but unreadable: the run stops
        var state = await _move.GetAsync(req.ItemId, req.LayerId, ct).ConfigureAwait(false);

        var sha = req.FileSha256 ?? await ReadShaAsync(req.FilePath, progress, ct).ConfigureAwait(false);

        SavedRun run;
        bool repeat, resumed = false, continued = false;
        if (state.State == MoveState.Copying)
        {
            var who = state.History.LastOrDefault(h => h.State == MoveState.Copying);
            if (saved is null) throw new CopyNoRecordException(who?.ByName, who?.At);
            if (saved.RunId != state.RunId) throw new MoveForeignRunException(who?.ByName, who?.At);
            run = saved; repeat = saved.IsRepeat; resumed = true;
            if (req.StartOver || !string.Equals(saved.Sha256, sha, StringComparison.Ordinal))
            {
                // A new export, or a deliberate start again: the run keeps its id, but nothing the run made from the
                // earlier file (staged file, finished or running job) is taken over.
                var stale = new List<string>(saved.StaleJobIds ?? Array.Empty<string>());
                if (saved.JobId is not null) stale.Add(saved.JobId);
                foreach (var j in await ListJobsAsync(req, saved.RunId, ct).ConfigureAwait(false)) stale.Add(j.Id);
                run = saved with
                {
                    SourcePoint = req.SourcePoint, SourceCount = req.SourceCount, Sha256 = sha,
                    StagingId = null, StagedCount = null, JobId = null, StaleJobIds = stale.Distinct().ToList(),
                };
                _memory.Save(key, run);
            }
            else continued = true;
        }
        else
        {
            if (saved is not null && state.RunId == saved.RunId && state.State is MoveState.Copied or MoveState.Verified)
            {
                // The copy was recorded and the add-in died before it let go of its notes.
                _memory.Clear(key);
                return new CopyRunResult(saved.RunId, saved.JobId, saved.IsRepeat, null, saved.SourceCount ?? req.SourceCount, true, true);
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
            // The id and the export's facts are saved before the request that uses the id.
            run = new SavedRun(Guid.NewGuid().ToString(), repeat, repeat ? state.RunId : null, req.SourcePoint, req.SourceCount, sha);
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
            return await ContinueAsync(req, key, run, repeat, resumed, continued, progress, afterCopy, ct).ConfigureAwait(false);
        }
        catch (CopyInterruptedException) { throw; }
        catch (Exception ex) { throw new CopyInterruptedException(run.RunId, Plain(ex), ex); }
    }

    private static async Task<string> ReadShaAsync(string path, IProgress<(double Fraction, string Message)>? progress, CancellationToken ct)
    {
        progress?.Report((0, "Checking the file"));
        return await ResumableUploader.Sha256Async(path, ct).ConfigureAwait(false);
    }

    private async Task<IReadOnlyList<ImportJob>> ListJobsAsync(CopyRunRequest req, string runId, CancellationToken ct)
    {
        try { return await PublishApi.ListRunJobsAsync(_client, req.ItemId, req.LayerId, runId, ct).ConfigureAwait(false); }
        catch (PortalException ex) when (ex.StatusCode is 404 or 400) { return Array.Empty<ImportJob>(); } // an older portal has no run listing
    }

    private async Task<CopyRunResult> ContinueAsync(CopyRunRequest req, string key, SavedRun run, bool repeat, bool resumed, bool continued,
        IProgress<(double Fraction, string Message)>? progress, Func<string, string, CancellationToken, Task>? afterCopy, CancellationToken ct)
    {
        // From here on only the run's own saved facts count: on a continued export they are the earlier ones.
        var count = run.SourceCount ?? req.SourceCount;
        var point = run.SourcePoint ?? req.SourcePoint;
        var stale = new HashSet<string>(run.StaleJobIds ?? Array.Empty<string>());

        // A copy this run already made from this very file (queued, running or finished) is picked up, never made twice.
        var made = (await ListJobsAsync(req, run.RunId, ct).ConfigureAwait(false)).Where(j => !stale.Contains(j.Id)).ToList();
        var job = made.FirstOrDefault(j => j.Id == run.JobId) ?? made.FirstOrDefault(j => j.Status == "succeeded") ?? made.FirstOrDefault();
        if (job is null && run.JobId is not null && !stale.Contains(run.JobId))
        {
            try { job = await PublishApi.GetJobAsync(_client, run.JobId, ct).ConfigureAwait(false); if (job.Status is "failed" or "cancelled") job = null; }
            catch (PortalException ex) when (ex.StatusCode == 404) { job = null; }
        }

        if (job is null)
        {
            var reuse = run.StagingId is not null && run.StagedCount == count;
            if (!reuse) run = await StageAsync(req, key, run, count, progress, ct).ConfigureAwait(false);
            try { job = await _jobs.StartAsync(req.ItemId, req.LayerId, run.StagingId!, req.SourceLayerName, req.IdColumn, run.RunId, ct).ConfigureAwait(false); }
            catch (PortalException ex) when (reuse && ex.StatusCode is 400 or 404 or 410)
            {
                // The saved file is gone from the portal (it keeps staged files for a while only): send it again.
                run = await StageAsync(req, key, run with { StagingId = null, StagedCount = null }, count, progress, ct).ConfigureAwait(false);
                job = await _jobs.StartAsync(req.ItemId, req.LayerId, run.StagingId!, req.SourceLayerName, req.IdColumn, run.RunId, ct).ConfigureAwait(false);
            }
            run = run with { JobId = job.Id };
            _memory.Save(key, run);
        }

        var wait = new Progress<(double Fraction, string Message)>(p => progress?.Report((0.4 + 0.5 * p.Fraction, p.Message)));
        job = await _jobs.WaitAsync(job, _pollEvery, wait, ct).ConfigureAwait(false);

        // The counts must agree before anything is recorded. If not, the layer stays in copying; starting the copy again is possible.
        if (CountProblem(count, run.StagedCount, job.InsertedFeatures) is { } problem)
            throw new CopyInterruptedException(run.RunId, problem + " Starting again stops on the same counts until the export is fixed.") { CountsDisagree = true };

        if (afterCopy is not null) await afterCopy(run.RunId, job.Id, ct).ConfigureAwait(false);
        await _move.StepAsync(req.ItemId, req.LayerId, MoveState.Copied, MoveState.Copying, run.RunId, sourcePoint: point, ct: CancellationToken.None).ConfigureAwait(false);
        _memory.Clear(key);
        progress?.Report((1, "Copied"));
        return new CopyRunResult(run.RunId, job.Id, repeat, job.Warning, job.InsertedFeatures ?? 0, resumed, continued);
    }

    private async Task<SavedRun> StageAsync(CopyRunRequest req, string key, SavedRun run, long count, IProgress<(double Fraction, string Message)>? progress, CancellationToken ct)
    {
        var up = new Progress<UploadProgress>(u => progress?.Report((u.TotalBytes > 0 ? 0.4 * u.BytesUploaded / u.TotalBytes : 0, u.Checking ? "Checking the file" : "Sending the file")));
        var staged = await _upload(req.FilePath, up, ct).ConfigureAwait(false);
        var layer = staged.Layers.FirstOrDefault(l => string.Equals(l.Name, req.SourceLayerName, StringComparison.Ordinal));
        if (layer is null)
            throw new CopyInterruptedException(run.RunId, $"The file has no layer named {req.SourceLayerName}, so nothing was copied.");
        run = run with { StagingId = staged.StagingId, StagedCount = layer.FeatureCount };
        _memory.Save(key, run);
        // Checked before the replace, so a short file never reaches the layer.
        if (layer.FeatureCount != count)
            throw new CopyInterruptedException(run.RunId, CountProblem(count, layer.FeatureCount, null)! + " Start the copy again once the export is fixed.");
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
