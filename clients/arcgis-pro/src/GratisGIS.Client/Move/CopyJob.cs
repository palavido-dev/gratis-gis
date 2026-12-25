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

    public Task<ImportJob> StartAsync(string itemId, string layerId, string stagingId, string sourceLayerName, string idColumn, bool onlyIfUnedited, CancellationToken ct = default) =>
        PublishApi.EnqueueMoveCopyAsync(_c, itemId, layerId, stagingId, sourceLayerName, idColumn, onlyIfUnedited, ct);

    /// <summary>Waits until the job succeeds. Throws <see cref="CopyJobFailedException"/> for a job that did not, and cancels the job when <paramref name="ct"/> is cancelled.</summary>
    public async Task<ImportJob> WaitAsync(ImportJob job, TimeSpan pollEvery, IProgress<(double Fraction, string Message)>? progress = null, CancellationToken ct = default)
    {
        var failures = 0;
        while (true)
        {
            if (ct.IsCancellationRequested)
            {
                try { await PublishApi.CancelJobAsync(_c, job.Id, CancellationToken.None).ConfigureAwait(false); } catch { /* it ends on its own, or the portal shows it */ }
                ct.ThrowIfCancellationRequested();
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

    private static ImportJob Finish(ImportJob job) => job.Status switch
    {
        "succeeded" => job,
        "cancelled" => throw new CopyJobFailedException(job.Id, job.ErrorMessage is { Length: > 0 } c ? c : "The copy was cancelled. The layer is as it was before.", cancelled: true),
        _ => throw new CopyJobFailedException(job.Id, job.ErrorMessage is { Length: > 0 } m ? m : "The portal could not copy the layer. The layer is as it was before."),
    };

    /// <summary>No answer at all, or the portal itself failing. A refusal (403, 404) is not worth asking again.</summary>
    private static bool IsTransient(PortalException ex) => ex.StatusCode is null or 408 or 429 or >= 500;
}
