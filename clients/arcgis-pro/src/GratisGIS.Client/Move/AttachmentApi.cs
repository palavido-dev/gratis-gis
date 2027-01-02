// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client.Move;

/// <summary>An address to send a file's bytes to, and the key the portal knows the file by afterwards.</summary>
public sealed record PresignedUpload(string UploadUrl, string PublicUrl, string Key);

/// <summary>One page of what the clean-up would do. Nothing has been removed.</summary>
public sealed record CleanUpPlanPage(
    IReadOnlyList<LedgerEntry> Stale,
    IReadOnlyList<LedgerEntry> OrphanOwned,
    IReadOnlyList<LedgerEntry> OrphanPersonal,
    string? NextCursor,
    string? Until);

/// <summary>One page of the clean-up that was done. <see cref="RemovedIds"/> are the files the portal says it removed; <see cref="Skipped"/> are files it left alone, with its reason.</summary>
public sealed record CleanUpResult(IReadOnlyList<string> RemovedIds, IReadOnlyList<(string Id, string Reason)> Skipped, string? NextCursor, string? Until);

/// <summary>What the portal found when it re-read one stored file: <see cref="Result"/> is "ok", "missing", "mismatch", "size-differs", "unreadable", "too-big" or "no-recorded-hash". Only "ok" means the stored bytes hash to the recorded value.</summary>
public sealed record StoredFile(string Id, string FeatureKey, string FileName, long RecordedSizeBytes, string? RecordedSha256, long? ActualSizeBytes, string? ActualSha256, string Result, string? ReadAt);

/// <summary>One page of the portal's re-read. <see cref="Complete"/> is true only on the last page when every file of it was answered; <see cref="FileCount"/> is the number of files the layer held then.</summary>
public sealed record StoredFilesPage(IReadOnlyList<StoredFile> Files, string? NextCursor, bool Complete, long? FileCount);

/// <summary>
/// The portal's attachment side of a move (server: move-attachments, attachments, storage presign): the ledger of what a
/// layer already holds, the upload of one file tagged with its copy job, and the clean-up of stale and orphaned files.
/// </summary>
public sealed class AttachmentApi
{
    private readonly PortalClient _c;
    private readonly IPartPutter _put;
    public AttachmentApi(PortalClient client, IPartPutter putter) { _c = client; _put = putter; }

    private static string Esc(string s) => Uri.EscapeDataString(s);
    private static string Base(string itemId, string layerId) => $"/items/{Esc(itemId)}/layers/{Esc(layerId)}/move-attachments";

    private static string? Str(JsonElement e, string name) => e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
    private static long Num(JsonElement e, string name) => e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetInt64() : 0;

    private static LedgerEntry Entry(JsonElement f) => new(
        Str(f, "id") ?? "", Str(f, "featureId") ?? "", Str(f, "fileName") ?? "", Num(f, "sizeBytes"), Str(f, "sha256"), Str(f, "copyJobId"));

    private static List<LedgerEntry> Entries(JsonElement e, string name)
    {
        var l = new List<LedgerEntry>();
        if (e.TryGetProperty(name, out var a) && a.ValueKind == JsonValueKind.Array) foreach (var f in a.EnumerateArray()) l.Add(Entry(f));
        return l;
    }

    /// <summary>Every file the layer holds, all pages. The portal pages by file id.</summary>
    public async Task<IReadOnlyList<LedgerEntry>> LedgerAsync(string itemId, string layerId, CancellationToken ct = default)
    {
        var all = new List<LedgerEntry>();
        string? after = null;
        do
        {
            var q = new List<KeyValuePair<string, string>> { new("limit", "2000") };
            if (after is not null) q.Add(new("after", after));
            var e = await _c.JsonAsync(HttpMethod.Get, Base(itemId, layerId), null, q, ct).ConfigureAwait(false);
            all.AddRange(Entries(e, "files"));
            after = Str(e, "nextCursor");
        } while (after is not null);
        return all;
    }

    /// <summary>
    /// Asks the portal to re-read the stored files of the layer, one page at a time, and hash them now. Read only. A portal that does not have this
    /// route answers 404 (a <see cref="PortalException"/> with that status); a portal that is busy answers 503.
    /// </summary>
    public async Task<StoredFilesPage> VerifyStoredAsync(string itemId, string layerId, string? after, int limit, CancellationToken ct = default)
    {
        var body = new Dictionary<string, object?> { ["limit"] = limit };
        if (after is not null) body["after"] = after;
        var e = await _c.JsonAsync(HttpMethod.Post, Base(itemId, layerId) + "/verify", body, null, ct).ConfigureAwait(false);
        var files = new List<StoredFile>();
        if (e.TryGetProperty("files", out var a) && a.ValueKind == JsonValueKind.Array)
            foreach (var f in a.EnumerateArray())
                files.Add(new StoredFile(Str(f, "id") ?? "", Str(f, "featureId") ?? "", Str(f, "fileName") ?? "", Num(f, "recordedSizeBytes"), Str(f, "recordedSha256"),
                    f.TryGetProperty("actualSizeBytes", out var z) && z.ValueKind == JsonValueKind.Number ? z.GetInt64() : null, Str(f, "actualSha256"), Str(f, "result") ?? "unreadable", Str(f, "readAt")));
        var complete = e.TryGetProperty("complete", out var c) && c.ValueKind == JsonValueKind.True;
        long? count = e.TryGetProperty("fileCount", out var n) && n.ValueKind == JsonValueKind.Number ? n.GetInt64() : null;
        return new StoredFilesPage(files, Str(e, "nextCursor"), complete, count);
    }

    /// <summary>Asks for an address to send one file to.</summary>
    public async Task<PresignedUpload> PresignAsync(string contentType, long sizeBytes, CancellationToken ct = default)
    {
        var e = await _c.JsonAsync(HttpMethod.Post, "/storage/presign-upload", new { kind = "feature-attachment", contentType, sizeBytes }, null, ct).ConfigureAwait(false);
        return new PresignedUpload(Str(e, "uploadUrl") ?? throw new PortalException("The portal gave no upload address."), Str(e, "publicUrl") ?? "", Str(e, "key") ?? "");
    }

    /// <summary>Sends the bytes to the address. A refused or lost send throws <see cref="PartPutException"/>.</summary>
    public Task PutAsync(PresignedUpload up, ReadOnlyMemory<byte> bytes, CancellationToken ct = default) => _put.PutAsync(up.UploadUrl, bytes, ct);

    /// <summary>
    /// Records an uploaded file on a feature, tagged with the copy job it is part of and with its sha256 (the portal checks the
    /// hash against the stored file). Registering the same stored file again returns the same record, so a retry is safe.
    /// </summary>
    public async Task RegisterAsync(string itemId, string layerId, string featureKey, string fileName, string mime, long sizeBytes, PresignedUpload up, string sha256, string copyJobId, CancellationToken ct = default)
    {
        var body = new { fileName, mime, sizeBytes, storageKey = up.Key, storageUrl = up.PublicUrl, copyJobId, sha256 };
        await _c.JsonAsync(HttpMethod.Post, $"/items/{Esc(itemId)}/layers/{Esc(layerId)}/features/{Esc(featureKey)}/attachments", body, null, ct).ConfigureAwait(false);
    }

    /// <summary>What the clean-up would do with one page of files. Removes nothing.</summary>
    public async Task<CleanUpPlanPage> PlanCleanUpAsync(string itemId, string layerId, string runId, string copyJobId, string? after, string? until, CancellationToken ct = default)
    {
        var e = await _c.JsonAsync(HttpMethod.Post, Base(itemId, layerId) + "/plan", Page(runId, copyJobId, after, until, null, null), null, ct).ConfigureAwait(false);
        return new CleanUpPlanPage(Entries(e, "stale"), Entries(e, "orphanOwned"), Entries(e, "orphanPersonal"), Str(e, "nextCursor"), Str(e, "until"));
    }

    /// <summary>
    /// The clean-up of one page. Only the stale files named in <paramref name="staleIds"/> and the person's own files named in
    /// <paramref name="agreeOwnFileIds"/> go; the portal refuses an id that is not in this page's plan and removes nothing then.
    /// </summary>
    public async Task<CleanUpResult> CleanUpAsync(string itemId, string layerId, string runId, string copyJobId, string? after, string? until, IReadOnlyList<string> staleIds, IReadOnlyList<string> agreeOwnFileIds, CancellationToken ct = default)
    {
        var e = await _c.JsonAsync(HttpMethod.Post, Base(itemId, layerId) + "/clean-up", Page(runId, copyJobId, after, until, staleIds, agreeOwnFileIds), null, ct).ConfigureAwait(false);
        var removed = new List<string>();
        if (e.TryGetProperty("removedIds", out var r) && r.ValueKind == JsonValueKind.Array) foreach (var x in r.EnumerateArray()) if (x.GetString() is { } id) removed.Add(id);
        var skipped = new List<(string, string)>();
        if (e.TryGetProperty("skipped", out var k) && k.ValueKind == JsonValueKind.Array) foreach (var x in k.EnumerateArray()) skipped.Add((Str(x, "id") ?? "", Str(x, "reason") ?? ""));
        return new CleanUpResult(removed, skipped, Str(e, "nextCursor"), Str(e, "until"));
    }

    private static Dictionary<string, object?> Page(string runId, string copyJobId, string? after, string? until, IReadOnlyList<string>? staleIds, IReadOnlyList<string>? agreeOwnFileIds)
    {
        var b = new Dictionary<string, object?> { ["runId"] = runId, ["copyJobId"] = copyJobId };
        if (after is not null) b["after"] = after;
        if (until is not null) b["until"] = until;
        if (staleIds is not null) b["staleIds"] = staleIds;
        if (agreeOwnFileIds is not null) b["agreeOwnFileIds"] = agreeOwnFileIds;
        return b;
    }
}
