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
/// <param name="CopyJobId">The copy that uploaded it, null for a file a person added.</param>
public sealed record LedgerEntry(string Id, string FeatureKey, string FileName, long SizeBytes, string? Sha256, string? CopyJobId);

public sealed record AttachmentPlan(
    IReadOnlyList<SourceAttachment> Upload,
    IReadOnlyList<SourceAttachment> AlreadyThere,
    /// <summary>Big files the server could not hash, matched by name and size to a file this layer's own move uploaded. Shown in the report.</summary>
    IReadOnlyList<SourceAttachment> MatchedWithoutHash,
    /// <summary>Files renamed because another file on the same record had their name. Listed in the report.</summary>
    IReadOnlyList<SourceAttachment> Renamed,
    /// <summary>Source files the add-in could not read.</summary>
    IReadOnlyList<SourceAttachment> Unreadable,
    /// <summary>Files this layer's own earlier moves uploaded that the source no longer has. Null when the plan stops: a plan that stops has no stale list at all.</summary>
    IReadOnlyList<LedgerEntry>? Stale)
{
    /// <summary>An unreadable file stops the move. A stopped plan uploads nothing and removes nothing.</summary>
    public bool Stops => Unreadable.Count > 0;

    /// <summary>What the clean-up may remove. Refuses unless the plan is complete, so a stopped plan can never be read as "everything is stale".</summary>
    public IReadOnlyList<string> StaleIds()
    {
        if (Stops || Stale is null) throw new InvalidOperationException("The attachment plan is not complete, so nothing may be cleaned up.");
        return Stale.Select(s => s.Id).ToList();
    }

    /// <summary>One line per problem or change, naming the record by the OBJECTID Pro shows, with the file and what to do.</summary>
    public IReadOnlyList<string> Messages()
    {
        var m = new List<string>();
        foreach (var u in Unreadable)
            m.Add($"Record {u.ObjectId}: the file {u.FileName} ({Size(u.SizeBytes)}) could not be read. Open the record in Pro and check that the file opens, or remove it from the record, then run the move again.");
        foreach (var r in Renamed)
            m.Add($"Record {r.ObjectId}: two files were called {r.OriginalName}. The second ({Size(r.SizeBytes)}) is stored as {r.FileName}. Nothing was lost.");
        foreach (var w in MatchedWithoutHash)
            m.Add($"Record {w.ObjectId}: {w.FileName} ({Size(w.SizeBytes)}) is too big for the portal to check, so it was matched by name and size to the file this move uploaded earlier.");
        return m;
    }

    internal static string Size(long b) => b >= 1L << 20 ? $"{b / (double)(1L << 20):0.#} MB" : b >= 1L << 10 ? $"{b / 1024.0:0.#} KB" : $"{b} bytes";
}

/// <summary>
/// Decides what to upload so a copy can resume (plan A2, H3): the run starts from the portal's list, not from
/// memory, so closing Pro part way is safe. Pure.
///
/// A file counts as already there only when its content hash matches. The one exception is a file the server
/// could not hash: it matches by name and size, and only an entry that one of this layer's own move runs
/// uploaded, never a file a person added. One ledger entry satisfies one source file.
///
/// Two files with one name on one record: the first by attachment id keeps the name, the next are stored as
/// "name (2).ext", "name (3).ext". The name depends only on the source, so a resumed move picks the same names.
/// </summary>
public static class AttachmentPlanner
{
    /// <param name="liveFeatureKeys">Every feature the source layer still has, with or without files. A file on a feature not in this set is an orphan, which the server cleans up.</param>
    /// <param name="ownJobs">The finished copy runs of this layer by this person. Only files from these runs are ever stale.</param>
    public static AttachmentPlan Plan(IEnumerable<SourceAttachment> source, IEnumerable<LedgerEntry> ledger, ISet<string> ownJobs, ISet<string> liveFeatureKeys)
    {
        var ledgerList = ledger.ToList();
        var src = source.ToList();
        var unreadable = src.Where(s => s.Sha256 is null).ToList();
        if (unreadable.Count > 0)
            return new AttachmentPlan(Array.Empty<SourceAttachment>(), Array.Empty<SourceAttachment>(), Array.Empty<SourceAttachment>(), Array.Empty<SourceAttachment>(), unreadable, null);

        var named = Rename(src, out var renamed);
        var byFeatureName = ledgerList.GroupBy(l => (l.FeatureKey, l.FileName)).ToDictionary(g => g.Key, g => g.ToList());
        var used = new HashSet<string>();
        var upload = new List<SourceAttachment>();
        var there = new List<SourceAttachment>();
        var weak = new List<SourceAttachment>();

        foreach (var s in named)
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

        // Stale: put there by this person's own earlier run, on a feature the source still has, and nothing in the source matches it now.
        var stale = ledgerList.Where(l => l.CopyJobId is not null && ownJobs.Contains(l.CopyJobId)
            && liveFeatureKeys.Contains(l.FeatureKey) && !used.Contains(l.Id)).ToList();
        return new AttachmentPlan(upload, there, weak, renamed, Array.Empty<SourceAttachment>(), stale);
    }

    private static List<SourceAttachment> Rename(List<SourceAttachment> src, out List<SourceAttachment> renamed)
    {
        renamed = new List<SourceAttachment>();
        var result = new List<SourceAttachment>();
        foreach (var g in src.GroupBy(s => s.FeatureKey))
        {
            var taken = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var ordered = g.OrderBy(s => s.AttachmentId).ToList();
            // A file whose own name is free keeps it first, so a file really named "IMG (2).jpg" is not renamed away.
            var firstOfName = new HashSet<long>(ordered.GroupBy(s => s.FileName, StringComparer.OrdinalIgnoreCase).Select(x => x.First().AttachmentId));
            foreach (var s in ordered.Where(x => firstOfName.Contains(x.AttachmentId))) taken.Add(s.FileName);
            foreach (var s in ordered)
            {
                if (firstOfName.Contains(s.AttachmentId)) { result.Add(s); continue; }
                var n = 2;
                string candidate;
                do { candidate = WithNumber(s.FileName, n++); } while (!taken.Add(candidate));
                var r = s with { FileName = candidate, OriginalName = s.FileName };
                result.Add(r);
                renamed.Add(r);
            }
        }
        return result.OrderBy(s => s.FeatureKey, StringComparer.Ordinal).ThenBy(s => s.AttachmentId).ToList();
    }

    private static string WithNumber(string name, int n)
    {
        var dot = name.LastIndexOf('.');
        return dot > 0 ? $"{name[..dot]} ({n}){name[dot..]}" : $"{name} ({n})";
    }
}
