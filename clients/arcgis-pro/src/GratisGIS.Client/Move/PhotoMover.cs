// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Security.Cryptography;

namespace GratisGIS.Client.Move;

/// <summary>What the Pro add-in supplies: the source layer's attachment table. Everything else here is plain code, so it is tested without Pro.</summary>
public interface IAttachmentSource
{
    /// <summary>Every file in the source's attachment table, each with its sha256 (null when the file could not be read). Every call must hash the bytes it reads now, never a value kept from an earlier call: the check lists twice and compares the two lists, which means nothing if the second only repeats the first.</summary>
    Task<IReadOnlyList<SourceAttachment>> ListAsync(CancellationToken ct);
    /// <summary>The bytes of one file.</summary>
    Task<byte[]> ReadAsync(SourceAttachment file, CancellationToken ct);
    /// <summary>The key of every feature the source layer still has, with or without files.</summary>
    Task<IReadOnlySet<string>> LiveFeatureKeysAsync(CancellationToken ct);
}

/// <param name="CopyJobId">The copy job whose rows are in. Every file uploaded here is tagged with it.</param>
/// <param name="AgreedOwnFileIds">Files a person added on a feature that is gone from the source, which the person has seen listed and agreed may be removed. Nothing else of a person's is ever removed.</param>
public sealed record PhotoRequest(string ItemId, string LayerId, string RunId, string CopyJobId, IReadOnlySet<string>? AgreedOwnFileIds = null);

/// <param name="PersonalOrphansLeft">A person's own files on features that are gone from the source. They stay until the person has seen this list and agreed.</param>
public sealed record PhotoResult(
    int Uploaded, int AlreadyThere, IReadOnlyList<string> Notes, int StaleRemoved, int OrphansRemoved, IReadOnlyList<LedgerEntry> PersonalOrphansLeft)
{
    /// <summary>The run and copy job this photo step worked for. The move report requires them to be the copy's own.</summary>
    public string? RunId { get; init; }
    public string? CopyJobId { get; init; }
}

/// <summary>The attachments of the source cannot be copied safely. The messages name each record and file and say what to do. Nothing was sent or removed.</summary>
public sealed class PhotosStoppedException(IReadOnlyList<string> messages) : Exception(string.Join(" ", messages))
{
    public IReadOnlyList<string> Messages { get; } = messages;
    /// <summary>True when this came from the up-front check, so nothing was copied. False when it came from the photo step: the rows are already in GratisGIS and the layer stays in copying.</summary>
    public bool BeforeAnythingCopied { get; init; }
}

/// <summary>Some files did not get across. The layer stays in copying, nothing was removed, and starting the copy again continues from what the portal holds.</summary>
public sealed class PhotosIncompleteException(IReadOnlyList<string> messages) : Exception("Some files could not be copied. " + string.Join(" ", messages) + " Start the copy again to continue where it stopped.")
{
    public IReadOnlyList<string> Messages { get; } = messages;
}

/// <summary>
/// The photo step of a copy (plan A1 and A2): plan from the portal's own list, upload what is missing tagged with the copy
/// job, then clean up. It is the <c>afterCopy</c> of <see cref="CopyRunner"/>, so a layer is only recorded as copied once the files
/// are across. Resuming starts again from the portal's list, never from memory.
///
/// A file is only ever removed when it is one a copy of this move uploaded and the source no longer has (stale), or sits on a feature
/// that is gone and a copy uploaded it (orphan). A stale file on a record with an upload still to do is removed only after every
/// upload on that record is confirmed. A person's own file is never removed unless they agreed to that exact file.
/// </summary>
public sealed class PhotoMover
{
    private readonly AttachmentApi _api;
    private readonly MoveApi _move;

    public PhotoMover(AttachmentApi api, MoveApi move) { _api = api; _move = move; }

    /// <summary>
    /// Run before the copy starts (the copy runner's <c>beforeCopy</c>): a source file over the portal's attachment limit would only be
    /// found after the rows were already replaced. Names each one by record and size and stops, so nothing is copied.
    /// </summary>
    public static async Task PreflightAsync(IAttachmentSource source, long limitBytes, CancellationToken ct = default)
    {
        var over = AttachmentLimit.Oversize(await source.ListAsync(ct).ConfigureAwait(false), limitBytes);
        if (over.Count == 0) return;
        throw new PhotosStoppedException(over.Take(10).Select(f =>
            $"Record {f.ObjectId}: the file {f.FileName} ({AttachmentPlan.Size(f.SizeBytes)}) is over the portal's limit of {AttachmentPlan.Size(limitBytes)}. Shrink it, or remove it from the record, then run the move again.")
            .Concat(over.Count > 10 ? new[] { $"And {over.Count - 10} more files over the limit." } : Array.Empty<string>()).ToList())
        { BeforeAnythingCopied = true };
    }

    public async Task<PhotoResult> RunAsync(PhotoRequest req, IAttachmentSource source, IProgress<(double Fraction, string Message)>? progress = null, CancellationToken ct = default)
    {
        progress = SafeProgress<(double Fraction, string Message)>.Wrap(progress);
        progress?.Report((0, "Reading the files on the portal"));
        var state = await _move.GetAsync(req.ItemId, req.LayerId, ct).ConfigureAwait(false);
        var jobs = MoveRuns.CurrentMoveJobs(state.History.Select(h => new MoveStepInfo(h.State, h.From, h.CopyJobId)).ToList(), req.CopyJobId);
        var ledger = await _api.LedgerAsync(req.ItemId, req.LayerId, ct).ConfigureAwait(false);
        var files = await source.ListAsync(ct).ConfigureAwait(false);
        var live = await source.LiveFeatureKeysAsync(ct).ConfigureAwait(false);

        var plan = AttachmentPlanner.Plan(files, ledger, jobs, new HashSet<string>(live));
        if (plan.Stops) throw new PhotosStoppedException(plan.Messages());

        // 1. Upload what is missing. A file that fails is noted and the rest go on; nothing is removed after a failure.
        var confirmed = new HashSet<long>();
        var failed = new List<string>();
        for (var i = 0; i < plan.Upload.Count; i++)
        {
            ct.ThrowIfCancellationRequested();
            var f = plan.Upload[i];
            progress?.Report((0.8 * i / Math.Max(1, plan.Upload.Count), $"Sending file {i + 1} of {plan.Upload.Count}"));
            try
            {
                await UploadOneAsync(req, source, f, ct).ConfigureAwait(false);
                confirmed.Add(f.AttachmentId);
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex) when (ex is PortalException or PartPutException or IOException or HashChangedException)
            {
                failed.Add($"Record {f.ObjectId}: {f.FileName} was not sent ({ex.Message}).");
            }
        }
        if (failed.Count > 0) throw new PhotosIncompleteException(failed);

        // 2. Clean up, a page at a time, from the portal's own plan. Only ids this plan names, and only in the page that holds them.
        progress?.Report((0.85, "Tidying up old files"));
        var staleOk = new HashSet<string>(plan.StaleIds());
        staleOk.UnionWith(plan.ReleasedAfterUpload(confirmed));
        var agreed = req.AgreedOwnFileIds ?? new HashSet<string>();
        string? after = null, until = null;
        var staleRemoved = 0;
        var orphansRemoved = 0;
        var personalLeft = new List<LedgerEntry>();
        var skippedNotes = new List<string>();
        do
        {
            ct.ThrowIfCancellationRequested();
            var page = await _api.PlanCleanUpAsync(req.ItemId, req.LayerId, req.RunId, req.CopyJobId, after, until, ct).ConfigureAwait(false);
            until ??= page.Until;
            var stale = page.Stale.Where(s => staleOk.Contains(s.Id)).Select(s => s.Id).ToList();
            var ownAgreed = page.OrphanPersonal.Where(o => agreed.Contains(o.Id)).Select(o => o.Id).ToList();
            personalLeft.AddRange(page.OrphanPersonal.Where(o => !agreed.Contains(o.Id)));
            if (stale.Count + ownAgreed.Count + page.OrphanOwned.Count > 0)
            {
                var done = await _api.CleanUpAsync(req.ItemId, req.LayerId, req.RunId, req.CopyJobId, after, until, stale, ownAgreed, ct).ConfigureAwait(false);
                // Counted from the portal's own list of what it removed, each by the list it came from, so a file it skipped is never counted.
                var gone = new HashSet<string>(done.RemovedIds);
                staleRemoved += stale.Count(gone.Contains);
                orphansRemoved += page.OrphanOwned.Count(o => gone.Contains(o.Id)) + ownAgreed.Count(gone.Contains);
                foreach (var (id, reason) in done.Skipped)
                {
                    var name = page.Stale.Concat(page.OrphanOwned).Concat(page.OrphanPersonal).FirstOrDefault(x => x.Id == id)?.FileName ?? id;
                    skippedNotes.Add($"{name} was left in place: {reason}");
                }
            }
            after = page.NextCursor;
        } while (after is not null);

        progress?.Report((1, "Files are across"));
        return new PhotoResult(plan.Upload.Count, plan.AlreadyThere.Count, plan.Messages().Concat(skippedNotes).ToList(), staleRemoved, orphansRemoved, personalLeft) { RunId = req.RunId, CopyJobId = req.CopyJobId };
    }

    private async Task UploadOneAsync(PhotoRequest req, IAttachmentSource source, SourceAttachment f, CancellationToken ct)
    {
        var bytes = await source.ReadAsync(f, ct).ConfigureAwait(false);
        // The file may have changed since it was hashed. Send only bytes that are the ones the plan was made for.
        var actual = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
        if (!string.Equals(actual, f.Sha256, StringComparison.OrdinalIgnoreCase)) throw new HashChangedException();
        var mime = MimeFor(f.FileName);
        var up = await _api.PresignAsync(mime, bytes.LongLength, ct).ConfigureAwait(false);
        await _api.PutAsync(up, bytes, ct).ConfigureAwait(false);
        await _api.RegisterAsync(req.ItemId, req.LayerId, f.FeatureKey, f.FileName, mime, bytes.LongLength, up, actual, req.CopyJobId, ct).ConfigureAwait(false);
    }

    /// <summary>The content type is data, not trusted: the portal decides what a file is. A plain guess from the name keeps pop-ups showing photos.</summary>
    public static string MimeFor(string fileName) => Path.GetExtension(fileName).ToLowerInvariant() switch
    {
        ".jpg" or ".jpeg" => "image/jpeg",
        ".png" => "image/png",
        ".gif" => "image/gif",
        ".tif" or ".tiff" => "image/tiff",
        ".pdf" => "application/pdf",
        ".txt" => "text/plain",
        _ => "application/octet-stream",
    };

    private sealed class HashChangedException() : Exception("the file changed after it was checked");
}
