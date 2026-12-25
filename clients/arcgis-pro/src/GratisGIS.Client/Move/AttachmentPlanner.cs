// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>One file in the source's attachment table.</summary>
/// <param name="FeatureKey">The feature the file belongs to, as the portal knows it (the source key).</param>
/// <param name="ObjectId">The OBJECTID Pro shows for the record, for messages to the person.</param>
/// <param name="AttachmentId">The source's own attachment id. It fixes the order of files that share a name, so a renamed file gets the same name on every run.</param>
/// <param name="Sha256">The add-in reads every file to upload it, so it always hashes it. Null means the file could not be read, which stops the move.</param>
/// <param name="OriginalName">Set when the plan renamed the file because another file on the record had the same name.</param>
public sealed record SourceAttachment(string FeatureKey, string ObjectId, long AttachmentId, string FileName, long SizeBytes, string? Sha256, string? OriginalName = null);

/// <summary>One file the portal layer already holds (the attachment ledger).</summary>
/// <param name="Sha256">Null for a file over the server's hash limit (25 MB), which the server could not hash.</param>
/// <param name="CopyJobId">The copy run that uploaded it, null for a file a person added.</param>
public sealed record LedgerEntry(string Id, string FeatureKey, string FileName, long SizeBytes, string? Sha256, string? CopyJobId);

public sealed record AttachmentPlan(
    IReadOnlyList<SourceAttachment> Upload,
    IReadOnlyList<SourceAttachment> AlreadyThere,
    /// <summary>Files stored under a numbered name because the record already holds a file of that name. Listed in the report.</summary>
    IReadOnlyList<SourceAttachment> Renamed,
    /// <summary>Source files the add-in could not read.</summary>
    IReadOnlyList<SourceAttachment> Unreadable,
    /// <summary>Files this layer's own earlier moves uploaded that the source no longer has. Null when the plan stops: a plan that stops has no stale list at all.</summary>
    IReadOnlyList<LedgerEntry>? Stale,
    /// <summary>Stale files on a record that still has uploads to do, with those uploads. They are held back until every upload on their record is confirmed. Null when the plan stops.</summary>
    IReadOnlyList<ReplacedFile>? Replaced = null)
{
    /// <summary>An unreadable file stops the move. A stopped plan uploads nothing and removes nothing.</summary>
    public bool Stops => Unreadable.Count > 0;

    /// <summary>
    /// What the clean-up may remove now. Refuses unless the plan is complete, so a stopped plan can never be read as
    /// "everything is stale". A stale file on a record that still has uploads to do is not in this list: see <see cref="ReleasedAfterUpload"/>.
    /// The link is the record, not the file name, so a file renamed in the source cannot lose its old copy before the new one is safe.
    /// </summary>
    public IReadOnlyList<string> StaleIds()
    {
        if (Stops || Stale is null) throw new InvalidOperationException("The attachment plan is not complete, so nothing may be cleaned up.");
        var held = (Replaced ?? Array.Empty<ReplacedFile>()).Select(r => r.Old.Id).ToHashSet();
        return Stale.Where(s => !held.Contains(s.Id)).Select(s => s.Id).ToList();
    }

    /// <summary>
    /// The held stale files that may go now, because every upload on their record is confirmed on the portal
    /// (<paramref name="confirmedAttachmentIds"/> are source attachment ids the add-in saw registered). A record where any
    /// upload failed keeps all its old files: the portal keeps the old copy rather than ending with neither.
    /// </summary>
    public IReadOnlyList<string> ReleasedAfterUpload(IReadOnlySet<long> confirmedAttachmentIds)
    {
        if (Stops || Replaced is null) throw new InvalidOperationException("The attachment plan is not complete, so nothing may be cleaned up.");
        return Replaced.Where(r => r.ReplacedBy.All(u => confirmedAttachmentIds.Contains(u.AttachmentId))).Select(r => r.Old.Id).ToList();
    }

    /// <summary>One line per problem or change, naming the record by the OBJECTID Pro shows, with the file and what to do.</summary>
    public IReadOnlyList<string> Messages()
    {
        var m = new List<string>();
        foreach (var u in Unreadable)
            m.Add(u.Sha256 is null
                ? $"Record {u.ObjectId}: the file {u.FileName} ({Size(u.SizeBytes)}) could not be read. Open the record in Pro and check that the file opens, or remove it from the record, then run the move again."
                : $"Record {u.ObjectId}: the file {u.FileName} ({Size(u.SizeBytes)}) came back with a blank or invalid content check, so it cannot be compared or copied safely. Nothing was sent. Run the move again; if this message comes back for the same file, open the record in Pro and check that the file opens, or remove it from the record.");
        foreach (var r in Renamed)
            m.Add($"Record {r.ObjectId}: the record already holds a file called {r.OriginalName}, so this one ({Size(r.SizeBytes)}) is stored as {r.FileName}. Nothing was lost.");
        return m;
    }

    internal static string Size(long b) => b >= 1L << 20 ? $"{b / (double)(1L << 20):0.#} MB" : b >= 1L << 10 ? $"{b / 1024.0:0.#} KB" : $"{b} bytes";
}

/// <summary>A stale file of this move, with every upload still to do on its record. It goes only after all of them are confirmed.</summary>
public sealed record ReplacedFile(LedgerEntry Old, IReadOnlyList<SourceAttachment> ReplacedBy);

/// <summary>One recorded step of a move, from the portal's move history.</summary>
/// <param name="From">The state before the step, null for the first step of a layer.</param>
/// <param name="CopyJobId">The copy job the layer's copy point named at that step (copied, verified and switched steps).</param>
public sealed record MoveStepInfo(MoveState State, MoveState? From, string? CopyJobId);

public static class MoveRuns
{
    /// <summary>
    /// The copy jobs of the move now in progress. A move starts at the last copying step that came from nothing,
    /// abandoned or switched back. Jobs of an earlier move (one that was switched and switched back, or abandoned)
    /// are not in the set: the portal copy those runs made has been live and people may rely on it.
    /// </summary>
    public static HashSet<string> CurrentMoveJobs(IReadOnlyList<MoveStepInfo> history, string? currentCopyJobId)
    {
        var start = 0;
        for (var i = 0; i < history.Count; i++)
            if (history[i].State == MoveState.Copying && history[i].From is null or MoveState.Abandoned or MoveState.SwitchedBack)
                start = i;
        var jobs = new HashSet<string>();
        for (var i = start; i < history.Count; i++)
            if (history[i].CopyJobId is { } j) jobs.Add(j);
        if (currentCopyJobId is not null) jobs.Add(currentCopyJobId);
        return jobs;
    }
}

/// <summary>
/// Decides what to upload so a copy can resume (plan A2, H3): the run starts from the portal's list, not from
/// memory, so closing Pro part way is safe. Pure.
///
/// The portal keeps files with the same name side by side, so a name is for the person, not a key. Matching:
/// 1. By content: a source file whose hash equals a ledger entry's hash on the same record is already there,
///    whatever either is called, and keeps that entry's name. One entry satisfies one file.
/// 2. Every file of a copy carries a sha256 the server checked against the stored object (a file without one is
///    refused at register, and the portal's size limit equals the hash limit). So there is no matching by name and
///    size: an entry with no hash never matches and its file is uploaded again.
///
/// Names: only files that still need uploading are named, from the names left on the record. A file keeps its
/// own name unless the record already holds one of that name (a person's file, another move's, or a file
/// already matched), then it is stored as "name (2).ext", the first free number.
///
/// Stale files are only ever files uploaded by <c>currentMoveJobs</c> (see <see cref="MoveRuns"/>),
/// on a record the source still has, that nothing in the source matches now. A stale file on a record that still
/// has uploads to do is held until all of them are confirmed. When a file's origin is not certain it stays.
/// </summary>
public static class AttachmentPlanner
{
    /// <param name="currentMoveJobs">The copy jobs of the move in progress, never earlier moves (<see cref="MoveRuns.CurrentMoveJobs"/>).</param>
    /// <param name="liveFeatureKeys">Every feature the source layer still has, with or without files. A file on a feature not in this set is an orphan, which the server cleans up.</param>
    public static AttachmentPlan Plan(IEnumerable<SourceAttachment> source, IEnumerable<LedgerEntry> ledger, ISet<string> currentMoveJobs, ISet<string> liveFeatureKeys)
    {
        var ledgerList = ledger.ToList();
        var src = source.ToList();
        // A missing, blank or badly formed hash counts as unreadable: such a file could never match anything, and the
        // server refuses a copy file without a valid sha256, so the person is told about it before anything is sent.
        var unreadable = src.Where(s => !IsSha256(s.Sha256)).ToList();
        if (unreadable.Count > 0)
            return new AttachmentPlan(Array.Empty<SourceAttachment>(), Array.Empty<SourceAttachment>(), Array.Empty<SourceAttachment>(), unreadable, null);

        var upload = new List<SourceAttachment>();
        var there = new List<SourceAttachment>();
        var renamed = new List<SourceAttachment>();
        var used = new HashSet<string>();
        var ledgerByFeature = ledgerList.GroupBy(l => l.FeatureKey).ToDictionary(g => g.Key, g => g.ToList());

        foreach (var g in src.GroupBy(s => s.FeatureKey))
        {
            var held = ledgerByFeature.TryGetValue(g.Key, out var h) ? h : new List<LedgerEntry>();
            var files = g.OrderBy(x => x.AttachmentId).ToList();
            var left = new List<SourceAttachment>();
            var taken = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            // 1. Content first, whatever the names are. This move's own uploads are matched before a file a person added
            //    (or another move left): the move's copy is the one that counts as done, so a person's identical file is
            //    never the one kept while the copy is called stale and removed.
            var heldOwnFirst = held.OrderBy(e => e.CopyJobId is not null && currentMoveJobs.Contains(e.CopyJobId) ? 0 : 1).ToList();
            foreach (var s in files)
            {
                var m = heldOwnFirst.FirstOrDefault(e => e.Sha256 is not null && !used.Contains(e.Id) &&
                    string.Equals(e.Sha256, s.Sha256, StringComparison.OrdinalIgnoreCase));
                if (m is null) { left.Add(s); continue; }
                used.Add(m.Id); taken.Add(m.FileName); there.Add(s);
            }

            var toUpload = left;

            // 3. Names for what still needs uploading. A name is taken by anything the record keeps: files that are
            //    not from this move's runs (a person's, another move's) and the files just matched.
            foreach (var e in held.Where(e => e.CopyJobId is null || !currentMoveJobs.Contains(e.CopyJobId))) taken.Add(e.FileName);
            // A file keeps its own name when nothing on the record holds it and no earlier file here claimed it, so a file
            // really called "IMG (2).jpg" is not pushed aside by numbering.
            var keeps = new HashSet<long>();
            foreach (var s in toUpload)
                if (taken.Add(s.FileName)) keeps.Add(s.AttachmentId);
            foreach (var s in toUpload)
            {
                if (keeps.Contains(s.AttachmentId)) { upload.Add(s); continue; }
                var n = 2;
                string candidate;
                do { candidate = WithNumber(s.FileName, n++); } while (!taken.Add(candidate));
                var r = s with { FileName = candidate, OriginalName = s.FileName };
                upload.Add(r);
                renamed.Add(r);
            }
        }

        var stale = ledgerList.Where(l => l.CopyJobId is not null && currentMoveJobs.Contains(l.CopyJobId)
            && liveFeatureKeys.Contains(l.FeatureKey) && !used.Contains(l.Id)).ToList();
        // A stale file on a record that still has uploads to do is held until every upload on that record is confirmed.
        var replaced = new List<ReplacedFile>();
        foreach (var old in stale)
        {
            var coming = upload.Where(u => u.FeatureKey == old.FeatureKey).ToList();
            if (coming.Count > 0) replaced.Add(new ReplacedFile(old, coming));
        }
        return new AttachmentPlan(upload, there, renamed, Array.Empty<SourceAttachment>(), stale, replaced);
    }

    /// <summary>A sha256 is 64 hexadecimal characters. Anything else (null, blank, short, not hex) is not a hash.</summary>
    public static bool IsSha256(string? h) =>
        h is { Length: 64 } && h.All(Uri.IsHexDigit);

    private static string WithNumber(string name, int n)
    {
        var dot = name.LastIndexOf('.');
        return dot > 0 ? $"{name[..dot]} ({n}){name[dot..]}" : $"{name} ({n})";
    }
}
