// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>One file in the source's attachment table.</summary>
/// <param name="FeatureKey">The feature the file belongs to, as the portal knows it (the source key).</param>
/// <param name="Sha256">The add-in reads every file to upload it, so it always hashes it. Null means the file could not be read, which stops the move.</param>
public sealed record SourceAttachment(string FeatureKey, string FileName, long SizeBytes, string? Sha256);

/// <summary>One file the portal layer already holds (the attachment ledger).</summary>
/// <param name="Sha256">Null for a file over the server's hash limit (25 MB), which the server could not hash.</param>
/// <param name="CopyJobId">The copy that uploaded it, null for a file a person added.</param>
public sealed record LedgerEntry(string Id, string FeatureKey, string FileName, long SizeBytes, string? Sha256, string? CopyJobId);

public sealed record AttachmentPlan(
    IReadOnlyList<SourceAttachment> Upload,
    IReadOnlyList<SourceAttachment> AlreadyThere,
    /// <summary>Big files the server could not hash, matched by name and size to a file this layer's own move uploaded. Shown in the report.</summary>
    IReadOnlyList<SourceAttachment> MatchedWithoutHash,
    /// <summary>Several files on one feature share a name. The portal keeps one per name.</summary>
    IReadOnlyList<string> NameClashes,
    /// <summary>Source files the add-in could not read.</summary>
    IReadOnlyList<SourceAttachment> Unreadable)
{
    /// <summary>A clash or an unreadable file stops the move. A stopped plan uploads nothing.</summary>
    public bool Stops => NameClashes.Count > 0 || Unreadable.Count > 0;
}

/// <summary>
/// Decides what to upload so a copy can resume (plan A2, H3): the run starts from the portal's list, not from
/// memory, so closing Pro part way is safe. Pure. Removing stale files and orphans is the server's clean-up.
///
/// A file counts as already there only when its content hash matches. The one exception is a file the server
/// could not hash: it matches by name and size, and only an entry that one of this layer's own move runs
/// uploaded, never a file a person added. One ledger entry satisfies one source file.
/// </summary>
public static class AttachmentPlanner
{
    public static AttachmentPlan Plan(IEnumerable<SourceAttachment> source, IEnumerable<LedgerEntry> ledger, ISet<string> ownJobs)
    {
        var src = source.ToList();
        var clashes = new List<string>();
        foreach (var g in src.GroupBy(s => s.FeatureKey))
            foreach (var dup in g.GroupBy(s => s.FileName).Where(x => x.Count() > 1))
                clashes.Add($"{g.Key}: {dup.Key}");
        var unreadable = src.Where(s => s.Sha256 is null).ToList();
        if (clashes.Count > 0 || unreadable.Count > 0)
            return new AttachmentPlan(Array.Empty<SourceAttachment>(), Array.Empty<SourceAttachment>(), Array.Empty<SourceAttachment>(), clashes, unreadable);

        var byFeatureName = ledger.GroupBy(l => (l.FeatureKey, l.FileName)).ToDictionary(g => g.Key, g => g.ToList());
        var used = new HashSet<string>();
        var upload = new List<SourceAttachment>();
        var there = new List<SourceAttachment>();
        var weak = new List<SourceAttachment>();

        foreach (var s in src)
        {
            var held = byFeatureName.TryGetValue((s.FeatureKey, s.FileName), out var l) ? l : new List<LedgerEntry>();
            var exact = held.FirstOrDefault(h => h.Sha256 is not null && !used.Contains(h.Id) &&
                string.Equals(h.Sha256, s.Sha256, StringComparison.OrdinalIgnoreCase));
            if (exact is not null) { used.Add(exact.Id); there.Add(s); continue; }

            var own = held.FirstOrDefault(h => h.Sha256 is null && !used.Contains(h.Id) && h.SizeBytes == s.SizeBytes &&
                h.CopyJobId is not null && ownJobs.Contains(h.CopyJobId));
            if (own is not null) { used.Add(own.Id); there.Add(s); weak.Add(s); continue; }

            upload.Add(s);
        }
        return new AttachmentPlan(upload, there, weak, clashes, unreadable);
    }
}
