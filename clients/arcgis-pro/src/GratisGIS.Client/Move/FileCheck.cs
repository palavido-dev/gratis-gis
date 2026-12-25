// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Globalization;

namespace GratisGIS.Client.Move;

/// <summary>The files comparison, or the plain reason it did not finish. Never both.</summary>
public sealed record FileCheckOutcome(FileComparison? Comparison, string? DidNotFinish);

/// <summary>
/// Compares the files of the source with the files of the portal layer, per record, by count and hash. Pure, so every rule has a hand-written case.
/// The files are equal only when every record holds the same files by hash on both sides and no hash is unknown. A hash that is missing on either
/// side (a file the add-in could not read, a file over the server's hash limit) is "cannot tell", never "same". A file on the portal that
/// the source does not have, whoever added it, is a difference: the layer is then not the source.
/// </summary>
public static class FileComparer
{
    private const int ShownDifferences = 10;

    /// <param name="portalFilesReread">True only when the portal re-read the stored files at check time. Only FileCheck sets it, from the server's own answer, and the ledger's recorded hashes are not that.</param>
    internal static FileComparison Compare(IReadOnlyList<SourceAttachment> source, IReadOnlyList<LedgerEntry> portal, CopyIdentity copy, bool portalFilesReread = false)
    {
        var diffs = new List<string>();
        // Record keys are matched the way rows are: trimmed, no braces, lower case, on both sides.
        var bySource = source.GroupBy(f => RowComparison.NormalizeId(f.FeatureKey), StringComparer.Ordinal).ToDictionary(g => g.Key, g => g.ToList(), StringComparer.Ordinal);
        var byPortal = portal.GroupBy(f => RowComparison.NormalizeId(f.FeatureKey), StringComparer.Ordinal).ToDictionary(g => g.Key, g => g.ToList(), StringComparer.Ordinal);

        foreach (var key in bySource.Keys.Union(byPortal.Keys, StringComparer.Ordinal).OrderBy(k => k, StringComparer.Ordinal))
        {
            bySource.TryGetValue(key, out var s);
            byPortal.TryGetValue(key, out var p);
            s ??= new(); p ??= new();
            var where = s.FirstOrDefault()?.ObjectId is { Length: > 0 } oid ? $"Record {oid}" : $"Record {key}";

            // A hash that is missing on either side cannot be compared at all.
            var unknownSource = s.Where(f => string.IsNullOrWhiteSpace(f.Sha256)).ToList();
            var unknownPortal = p.Where(f => string.IsNullOrWhiteSpace(f.Sha256)).ToList();
            foreach (var f in unknownSource) diffs.Add($"{where}: the source file {f.FileName} has no content check, so it cannot be compared.");
            foreach (var f in unknownPortal) diffs.Add($"{where}: the file {f.FileName} in GratisGIS has no content check (it may be over the size the portal hashes), so it cannot be compared.");

            // The rest by hash, as a multiset: the same hash twice on one record has to be there twice.
            var src = s.Where(f => !string.IsNullOrWhiteSpace(f.Sha256)).GroupBy(f => f.Sha256!.ToLowerInvariant()).ToDictionary(g => g.Key, g => g.ToList());
            var por = p.Where(f => !string.IsNullOrWhiteSpace(f.Sha256)).GroupBy(f => f.Sha256!.ToLowerInvariant()).ToDictionary(g => g.Key, g => g.ToList());
            foreach (var h in src.Keys.Union(por.Keys).OrderBy(x => x, StringComparer.Ordinal))
            {
                var a = src.TryGetValue(h, out var sa) ? sa : new();
                var b = por.TryGetValue(h, out var pb) ? pb : new();
                if (a.Count > b.Count)
                    diffs.Add($"{where}: {(a.Count - b.Count == 1 ? "a file" : $"{a.Count - b.Count} files")} of the source ({a[0].FileName}) {(a.Count - b.Count == 1 ? "is" : "are")} missing in GratisGIS.");
                else if (b.Count > a.Count)
                    diffs.Add($"{where}: {(b.Count - a.Count == 1 ? "a file" : $"{b.Count - a.Count} files")} in GratisGIS ({b[0].FileName}) {(b.Count - a.Count == 1 ? "is" : "are")} not in the source.");
            }
        }

        var shown = diffs.Take(ShownDifferences).ToList();
        if (diffs.Count > ShownDifferences) shown.Add($"And {(diffs.Count - ShownDifferences).ToString(CultureInfo.InvariantCulture)} more differences.");
        return new FileComparison(source.Count, portal.Count, diffs.Count == 0, copy.RunId, copy.CopyJobId, shown, portalFilesReread);
    }
}

/// <summary>
/// Reads both sides and compares them. The source is listed before and after the portal is read, and the two lists have to agree, so a file added,
/// replaced or deleted in the source while the files were being compared is seen and never assumed away. Read only on both sides.
/// </summary>
public sealed class FileCheck
{
    private readonly AttachmentApi _api;
    public FileCheck(AttachmentApi api) { _api = api; }

    public async Task<FileCheckOutcome> RunAsync(IAttachmentSource source, string itemId, string layerId, CopyIdentity copy, CancellationToken ct = default)
    {
        try
        {
            // Each side is read twice, source then portal then source then portal, and the two reads of each side must agree.
            var before = await source.ListAsync(ct).ConfigureAwait(false);
            var portal = await _api.LedgerAsync(itemId, layerId, ct).ConfigureAwait(false);
            var after = await source.ListAsync(ct).ConfigureAwait(false);
            var portalAfter = await _api.LedgerAsync(itemId, layerId, ct).ConfigureAwait(false);
            if (!SameFiles(before, after))
                return new FileCheckOutcome(null, "the source's files changed while they were being compared. Run the check again.");
            if (!SamePortalFiles(portal, portalAfter))
                return new FileCheckOutcome(null, "the files in GratisGIS changed while they were being compared. Run the check again.");
            // The ledger's hashes are the ones recorded at upload. Re-reading the stored files is a server check that does not exist yet, so the result says it was not done.
            return new FileCheckOutcome(FileComparer.Compare(before, portal, copy, portalFilesReread: false), null);
        }
        catch (OperationCanceledException)
        {
            return new FileCheckOutcome(null, "it was cancelled.");
        }
        catch (Exception e)
        {
            return new FileCheckOutcome(null, e.Message.Length > 0 ? e.Message : "something went wrong.");
        }
    }

    private static bool SamePortalFiles(IReadOnlyList<LedgerEntry> a, IReadOnlyList<LedgerEntry> b)
    {
        if (a.Count != b.Count) return false;
        static string Key(LedgerEntry f) => $"{f.Id}|{f.FeatureKey}|{f.SizeBytes}|{(string.IsNullOrWhiteSpace(f.Sha256) ? "no-hash" : f.Sha256)}|{f.CopyJobId}";
        return a.Select(Key).OrderBy(x => x, StringComparer.Ordinal).SequenceEqual(b.Select(Key).OrderBy(x => x, StringComparer.Ordinal), StringComparer.Ordinal);
    }

    /// <summary>The same files on the same records with the same hashes. A file with no hash on both lists is the same file still without one: the comparer reports it as "cannot compare".</summary>
    private static bool SameFiles(IReadOnlyList<SourceAttachment> a, IReadOnlyList<SourceAttachment> b)
    {
        if (a.Count != b.Count) return false;
        static string Key(SourceAttachment f) => $"{f.FeatureKey}|{f.AttachmentId}|{f.SizeBytes}|{(string.IsNullOrWhiteSpace(f.Sha256) ? "no-hash" : f.Sha256)}";
        return a.Select(Key).OrderBy(x => x, StringComparer.Ordinal).SequenceEqual(b.Select(Key).OrderBy(x => x, StringComparer.Ordinal), StringComparer.Ordinal);
    }
}
