// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>One file in the source's attachment table.</summary>
/// <param name="FeatureKey">The feature the file belongs to, as the portal knows it (the source key).</param>
/// <param name="Sha256">Null when the add-in did not hash it. Such a file is matched by name and size and reported, never skipped silently.</param>
public sealed record SourceAttachment(string FeatureKey, string FileName, long SizeBytes, string? Sha256);

/// <summary>One file the portal layer already holds (the attachment ledger).</summary>
/// <param name="CopyJobId">The copy that uploaded it, null for a file a person added.</param>
public sealed record LedgerEntry(string Id, string FeatureKey, string FileName, long SizeBytes, string? Sha256, string? CopyJobId);

public sealed record AttachmentPlan(
    IReadOnlyList<SourceAttachment> Upload,
    IReadOnlyList<SourceAttachment> AlreadyThere,
    /// <summary>Files matched by name and size only, because one side has no hash. Shown in the report.</summary>
    IReadOnlyList<SourceAttachment> MatchedWithoutHash,
    /// <summary>Several files on one feature share a name. The portal keeps one per name, so the move stops (check code).</summary>
    IReadOnlyList<string> NameClashes);

/// <summary>
/// Decides what to upload so a copy can resume (plan A2, H3): the run starts from the portal's list, not from
/// memory, so closing Pro part way is safe. Pure. Removing stale files and orphans is the server's clean-up;
/// this only decides the uploads and what the report says.
/// </summary>
public static class AttachmentPlanner
{
    public static AttachmentPlan Plan(IEnumerable<SourceAttachment> source, IEnumerable<LedgerEntry> ledger)
    {
        var byFeatureName = ledger.GroupBy(l => (l.FeatureKey, l.FileName)).ToDictionary(g => g.Key, g => g.ToList());
        var upload = new List<SourceAttachment>();
        var there = new List<SourceAttachment>();
        var weak = new List<SourceAttachment>();
        var clashes = new List<string>();

        foreach (var g in source.GroupBy(s => s.FeatureKey))
        {
            foreach (var dup in g.GroupBy(s => s.FileName).Where(x => x.Count() > 1))
                clashes.Add($"{g.Key}: {dup.Key}");

            foreach (var s in g)
            {
                var held = byFeatureName.TryGetValue((s.FeatureKey, s.FileName), out var l) ? l : null;
                if (held is null) { upload.Add(s); continue; }

                if (s.Sha256 is not null && held.Any(h => h.Sha256 == s.Sha256)) { there.Add(s); continue; }
                if (s.Sha256 is null || held.All(h => h.Sha256 is null))
                {
                    // One side has no hash: same name and size is the best we can say. Say it.
                    if (held.Any(h => h.SizeBytes == s.SizeBytes)) { there.Add(s); weak.Add(s); continue; }
                }
                // Same name, different content: upload the new one. The old one becomes stale if a copy of this person put it there.
                upload.Add(s);
            }
        }
        return new AttachmentPlan(upload, there, weak, clashes);
    }
}
