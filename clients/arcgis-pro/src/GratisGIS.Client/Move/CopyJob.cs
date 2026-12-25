// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Publish;

namespace GratisGIS.Client.Move;

/// <summary>The portal's import job ended without a copy: it failed, was refused by the edit guard, or was cancelled. The text is the portal's own.</summary>
public sealed class CopyJobFailedException : Exception
{
    public string JobId { get; }
    public bool Cancelled { get; }
    public CopyJobFailedException(string jobId, string message, bool cancelled = false) : base(message) { JobId = jobId; Cancelled = cancelled; }
}

/// <summary>How a copy that the person stopped ended.</summary>
public enum StopOutcome { Stopped, AlreadyFinished, StillStopping, Unknown }

/// <summary>The person stopped the copy. <see cref="Message"/> says plainly how it ended.</summary>
public sealed class CopyStoppedException : OperationCanceledException
{
    public string JobId { get; }
    public StopOutcome Outcome { get; }
    public CopyStoppedException(string jobId, StopOutcome outcome) : base(MessageFor(jobId, outcome)) { JobId = jobId; Outcome = outcome; }

    private static string MessageFor(string jobId, StopOutcome o) => o switch
    {
        StopOutcome.Stopped => "Stopped. The earlier copy is unchanged.",
        StopOutcome.AlreadyFinished => "The copy had already finished before it could be stopped.",
        StopOutcome.StillStopping => $"Still stopping. The portal has not stopped the copy yet, and the earlier copy stays as it is until it has. Check the layer again in a moment (job {jobId}).",
        _ => $"The add-in could not confirm how the copy ended. Open the layer in the portal to check (job {jobId}).",
    };
}

/// <summary>
/// Starts a move's copy on the portal and waits for it. The copy is one replace import that keeps the source's own
/// ids; the portal writes it in one transaction, so a failed or cancelled copy leaves the layer as it was.
/// A short network drop while waiting does not lose the copy: the job runs on the portal, so the add-in asks again.
/// </summary>
public sealed class CopyJobs
{
    /// <summary>Failed asks in a row before the wait gives up. The job itself keeps running on the portal.</summary>
    public const int MaxAskFailuresInARow = 20;

    private readonly PortalClient _c;
    private readonly Func<TimeSpan, CancellationToken, Task> _delay;

    public CopyJobs(PortalClient client, Func<TimeSpan, CancellationToken, Task>? delay = null)
    {
        _c = client;
        _delay = delay ?? ((d, ct) => Task.Delay(d, ct));
    }

    public async Task<ImportJob> StartAsync(string itemId, string layerId, string stagingId, string sourceLayerName, string idColumn, string? runId = null, CancellationToken ct = default)
    {
        try { return await PublishApi.EnqueueMoveCopyAsync(_c, itemId, layerId, stagingId, sourceLayerName, idColumn, runId, ct).ConfigureAwait(false); }
        catch (PortalException ex) when (PortalTooOldException.IsUnknownField(ex)) { throw new PortalTooOldException(ex); }
    }

    /// <summary>Waits until the job succeeds. Throws <see cref="CopyJobFailedException"/> for a job that did not, and cancels the job when <paramref name="ct"/> is cancelled.</summary>
    public async Task<ImportJob> WaitAsync(ImportJob job, TimeSpan pollEvery, IProgress<(double Fraction, string Message)>? progress = null, CancellationToken ct = default)
    {
        progress = SafeProgress<(double Fraction, string Message)>.Wrap(progress);
        var failures = 0;
        while (true)
        {
            if (ct.IsCancellationRequested)
            {
                var how = await StopAsync(job).ConfigureAwait(false);
                throw new CopyStoppedException(job.Id, how);
            }
            if (job.IsTerminal) return Finish(job);
            try { await _delay(pollEvery, ct).ConfigureAwait(false); } catch (OperationCanceledException) { continue; }
            try
            {
                job = await PublishApi.GetJobAsync(_c, job.Id, ct).ConfigureAwait(false);
                failures = 0;
            }
            catch (OperationCanceledException) { continue; }
            catch (PortalException ex) when (IsTransient(ex))
            {
                if (++failures >= MaxAskFailuresInARow)
                    throw new PortalException($"The portal could not be reached to ask how the copy is going. The copy keeps running on the portal (job {job.Id}); open the layer in the portal to see how it ended.", ex.StatusCode, ex);
                continue;
            }
            progress?.Report((job.IsTerminal ? 1.0 : job.Fraction ?? 0.0, job.Status == "queued" ? "Waiting for the portal to start the copy" : "Copying features"));
        }
    }

    /// <summary>How long the add-in asks how a stopped copy ended before it looks at whether the worker is still alive.</summary>
    public static readonly TimeSpan StopWait = TimeSpan.FromSeconds(60);
    /// <summary>Longest it keeps waiting while the worker shows signs of life.</summary>
    public static readonly TimeSpan StopWaitMax = TimeSpan.FromMinutes(15);
    /// <summary>A worker whose heartbeat has not changed for this long counts as gone.</summary>
    public static readonly TimeSpan HeartbeatFresh = TimeSpan.FromSeconds(120);

    /// <summary>
    /// Sends one cancel, then keeps asking (not tied to the person's cancel) until the job is over. After
    /// <see cref="StopWait"/> it keeps going only while a cancel is pending and the worker's heartbeat still changes
    /// (clock-free: it compares the heartbeat with what it saw before), up to <see cref="StopWaitMax"/>.
    /// </summary>
    private async Task<StopOutcome> StopAsync(ImportJob job)
    {
        try { await PublishApi.CancelJobAsync(_c, job.Id, CancellationToken.None).ConfigureAwait(false); } catch { /* the asks below show how it went */ }
        var waited = TimeSpan.Zero;
        var step = TimeSpan.FromSeconds(1);
        string? beat = null;
        var beatChangedAt = TimeSpan.Zero;
        ImportJob? last = null;
        while (true)
        {
            try
            {
                var j = await PublishApi.GetJobAsync(_c, job.Id, CancellationToken.None).ConfigureAwait(false);
                last = j;
                if (j.IsTerminal) return j.Status == "succeeded" ? StopOutcome.AlreadyFinished : j.Status == "cancelled" || j.Status == "failed" ? StopOutcome.Stopped : StopOutcome.Unknown;
                if (j.LastHeartbeat != beat) { beat = j.LastHeartbeat; beatChangedAt = waited; }
            }
            catch (PortalException) { /* ask again */ }
            var alive = last is { CancelRequested: true } && waited - beatChangedAt < HeartbeatFresh;
            if (waited >= StopWaitMax || (waited >= StopWait && !alive))
                return alive ? StopOutcome.StillStopping : StopOutcome.Unknown;
            await _delay(step, CancellationToken.None).ConfigureAwait(false);
            waited += step;
        }
    }

    private static ImportJob Finish(ImportJob job) => job.Status switch
    {
        "succeeded" => job,
        "cancelled" => throw new CopyJobFailedException(job.Id, job.ErrorMessage is { Length: > 0 } c ? c : "The copy was cancelled. The layer is as it was before.", cancelled: true),
        _ => throw new CopyJobFailedException(job.Id, job.ErrorMessage is { Length: > 0 } m ? m : "The portal could not copy the layer. The layer is as it was before."),
    };

    /// <summary>No answer at all, or the portal itself failing. A refusal (403, 404) is not worth asking again.</summary>
    private static bool IsTransient(PortalException ex) => ex.StatusCode is null or 408 or 429 or >= 500;
}
