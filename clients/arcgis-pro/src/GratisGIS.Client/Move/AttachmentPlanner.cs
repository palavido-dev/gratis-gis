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
    /// <summary>Big files the server could not hash, matched by name and size to a file this layer's own move uploaded. Shown in the report.</summary>
    IReadOnlyList<SourceAttachment> MatchedWithoutHash,
    /// <summary>Files stored under a numbered name because the record already holds a file of that name. Listed in the report.</summary>
    IReadOnlyList<SourceAttachment> Renamed,
    /// <summary>Source files the add-in could not read.</summary>
    IReadOnlyList<SourceAttachment> Unreadable,
    /// <summary>Files this layer's own earlier moves uploaded that the source no longer has. Null when the plan stops: a plan that stops has no stale list at all.</summary>
    IReadOnlyList<LedgerEntry>? Stale,
    /// <summary>Stale files whose replacement is still to be uploaded, with the uploads that replace them. Null when the plan stops.</summary>
    IReadOnlyList<ReplacedFile>? Replaced = null)
{
    /// <summary>An unreadable file stops the move. A stopped plan uploads nothing and removes nothing.</summary>
    public bool Stops => Unreadable.Count > 0;

    /// <summary>
    /// What the clean-up may remove now. Refuses unless the plan is complete, so a stopped plan can never be read as
    /// "everything is stale". A file whose replacement is not on the portal yet is not in this list: see <see cref="ReleasedAfterUpload"/>.
    /// </summary>
    public IReadOnlyList<string> StaleIds()
    {
        if (Stops || Stale is null) throw new InvalidOperationException("The attachment plan is not complete, so nothing may be cleaned up.");
        var held = (Replaced ?? Array.Empty<ReplacedFile>()).Select(r => r.Old.Id).ToHashSet();
        return Stale.Where(s => !held.Contains(s.Id)).Select(s => s.Id).ToList();
    }

    /// <summary>
    /// The replaced files that may go now, because every upload that replaces them is confirmed on the portal
    /// (<paramref name="confirmedAttachmentIds"/> are source attachment ids the add-in saw registered). A file whose
    /// replacement failed to upload is not released: the portal keeps the old copy rather than ending with neither.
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
            m.Add($"Record {u.ObjectId}: the file {u.FileName} ({Size(u.SizeBytes)}) could not be read. Open the record in Pro and check that the file opens, or remove it from the record, then run the move again.");
        foreach (var r in Renamed)
            m.Add($"Record {r.ObjectId}: the record already holds a file called {r.OriginalName}, so this one ({Size(r.SizeBytes)}) is stored as {r.FileName}. Nothing was lost.");
        foreach (var w in MatchedWithoutHash)
            m.Add($"Record {w.ObjectId}: {w.FileName} ({Size(w.SizeBytes)}) is too big for the portal to check, so it was matched by name and size to the file this move uploaded earlier. It was not uploaded again.");
        return m;
    }

    internal static string Size(long b) => b >= 1L << 20 ? $"{b / (double)(1L << 20):0.#} MB" : b >= 1L << 10 ? $"{b / 1024.0:0.#} KB" : $"{b} bytes";
}

/// <summary>A file of this move that the source no longer has as it was, with the upload(s) that take its place.</summary>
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
/// 2. A file the server could not hash (over 25 MB) matches by name and size, but only an entry that one of
///    this move's own runs uploaded, and only where nothing can pair it with the wrong file: the record's
///    source names must be unique and the ledger must hold no numbered family of that name. Otherwise it is
///    uploaded again. An extra copy is a nuisance, a missing file is lost data.
///
/// Names: only files that still need uploading are named, from the names left on the record. A file keeps its
/// own name unless the record already holds one of that name (a person's file, another move's, or a file
/// already matched), then it is stored as "name (2).ext", the first free number.
///
/// Stale files are only ever files uploaded by <paramref name="currentMoveJobs"/> (see <see cref="MoveRuns"/>),
/// on a record the source still has, that nothing in the source matches now. When a file's origin is not certain it stays.
/// </summary>
public static class AttachmentPlanner
{
    /// <param name="currentMoveJobs">The copy jobs of the move in progress, never earlier moves (<see cref="MoveRuns.CurrentMoveJobs"/>).</param>
    /// <param name="liveFeatureKeys">Every feature the source layer still has, with or without files. A file on a feature not in this set is an orphan, which the server cleans up.</param>
    public static AttachmentPlan Plan(IEnumerable<SourceAttachment> source, IEnumerable<LedgerEntry> ledger, ISet<string> currentMoveJobs, ISet<string> liveFeatureKeys)
    {
        var ledgerList = ledger.ToList();
        var src = source.ToList();
        var unreadable = src.Where(s => s.Sha256 is null).ToList();
        if (unreadable.Count > 0)
            return new AttachmentPlan(Array.Empty<SourceAttachment>(), Array.Empty<SourceAttachment>(), Array.Empty<SourceAttachment>(), Array.Empty<SourceAttachment>(), unreadable, null);

        var upload = new List<SourceAttachment>();
        var there = new List<SourceAttachment>();
        var weak = new List<SourceAttachment>();
        var renamed = new List<SourceAttachment>();
        var used = new HashSet<string>();
        var ledgerByFeature = ledgerList.GroupBy(l => l.FeatureKey).ToDictionary(g => g.Key, g => g.ToList());

        foreach (var g in src.GroupBy(s => s.FeatureKey))
        {
            var held = ledgerByFeature.TryGetValue(g.Key, out var h) ? h : new List<LedgerEntry>();
            var files = g.OrderBy(x => x.AttachmentId).ToList();
            var left = new List<SourceAttachment>();
            var taken = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            // 1. Content first, whatever the names are.
            foreach (var s in files)
            {
                var m = held.FirstOrDefault(e => e.Sha256 is not null && !used.Contains(e.Id) &&
                    string.Equals(e.Sha256, s.Sha256, StringComparison.OrdinalIgnoreCase));
                if (m is null) { left.Add(s); continue; }
                used.Add(m.Id); taken.Add(m.FileName); there.Add(s);
            }

            // 2. Big files the server could not hash.
            var weakOk = WeakMatchAllowed(files, held, currentMoveJobs);
            var toUpload = new List<SourceAttachment>();
            foreach (var s in left)
            {
                var m = weakOk ? held.FirstOrDefault(e => e.Sha256 is null && !used.Contains(e.Id) && e.SizeBytes == s.SizeBytes &&
                    e.CopyJobId is not null && currentMoveJobs.Contains(e.CopyJobId) && string.Equals(e.FileName, s.FileName, StringComparison.OrdinalIgnoreCase)) : null;
                if (m is null) { toUpload.Add(s); continue; }
                used.Add(m.Id); taken.Add(m.FileName); there.Add(s); weak.Add(s);
            }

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
        // A stale file with an upload of its own name coming is a replacement: it goes only after the new copy is confirmed.
        var replaced = new List<ReplacedFile>();
        foreach (var old in stale)
        {
            var coming = upload.Where(u => u.FeatureKey == old.FeatureKey &&
                string.Equals(Family(u.OriginalName ?? u.FileName), Family(old.FileName), StringComparison.OrdinalIgnoreCase)).ToList();
            if (coming.Count > 0) replaced.Add(new ReplacedFile(old, coming));
        }
        return new AttachmentPlan(upload, there, weak, renamed, Array.Empty<SourceAttachment>(), stale, replaced);
    }

    /// <summary>
    /// Name and size alone can pair a big file with the wrong one when names have been numbered or a file was removed
    /// from a group. Allow it only when the source names on the record are unique and the ledger holds no
    /// "name (n)" family on it.
    /// </summary>
    private static bool WeakMatchAllowed(List<SourceAttachment> files, List<LedgerEntry> held, ISet<string> jobs)
    {
        if (files.GroupBy(f => f.FileName, StringComparer.OrdinalIgnoreCase).Any(x => x.Count() > 1)) return false;
        var families = held.Where(e => e.CopyJobId is not null && jobs.Contains(e.CopyJobId))
            .GroupBy(e => Family(e.FileName), StringComparer.OrdinalIgnoreCase);
        return !families.Any(x => x.Count() > 1);
    }

    /// <summary>"IMG (2).jpg" and "IMG.jpg" are one family.</summary>
    private static string Family(string name)
    {
        var dot = name.LastIndexOf('.');
        var stem = dot > 0 ? name[..dot] : name;
        var ext = dot > 0 ? name[dot..] : "";
        var m = System.Text.RegularExpressions.Regex.Match(stem, @"^(.*) \(\d+\)$");
        return (m.Success ? m.Groups[1].Value : stem) + ext;
    }

    private static string WithNumber(string name, int n)
    {
        var dot = name.LastIndexOf('.');
        return dot > 0 ? $"{name[..dot]} ({n}){name[dot..]}" : $"{name} ({n})";
    }
}
