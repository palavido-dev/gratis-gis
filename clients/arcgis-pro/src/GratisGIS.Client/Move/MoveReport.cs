// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Globalization;

namespace GratisGIS.Client.Move;

/// <summary>A warning the person accepted before the copy. The detail names the field, domain or copy it was about, because the report outlives the screen.</summary>
public sealed record AcceptedWarning(string Title, string Detail);

/// <summary>
/// The source's fingerprint taken BEFORE the copy read anything, for one run. It must be made by the same hashing code with exactly the
/// check's settings (the same hashed fields and kinds, the same grid, the same time zone and gap choices), or it will not match and the
/// move is not proven. When a run continued on an earlier export, it is the fingerprint taken for that earlier export, not a new one.
/// </summary>
public sealed record SourceFingerprint(string RunId, string Digest);

/// <summary>
/// The result of comparing the files of the source with the files of the portal, per record, by count and hash. Only the comparer can make one
/// (the constructor is internal and the values cannot be changed afterwards), so no other code can say "match". It counts both sides itself:
/// a layer with no files is 0 and 0, and a layer whose read failed or was skipped has no comparison at all.
/// </summary>
public sealed record FileComparison
{
    public long SourceFiles { get; }
    public long PortalFiles { get; }
    /// <summary>True only when every record has the same files by count and hash, and no hash was unknown on either side.</summary>
    public bool Matches { get; }
    /// <summary>The copy this comparison was made for.</summary>
    public string RunId { get; }
    public string CopyJobId { get; }
    /// <summary>What differs, by record, in plain words (at most the first ten, then a count of the rest). Empty when the files match.</summary>
    public IReadOnlyList<string> Differences { get; }
    /// <summary>
    /// True only when the portal re-read the stored files at check time and hashed them. False means the portal side is the hash recorded at upload,
    /// read from the database: a stored file that was lost or damaged later would still show there as matching.
    /// </summary>
    public bool PortalFilesReread { get; }
    /// <summary>
    /// True when the portal has no way to re-read stored files (an older portal, without the route). Told apart from "the re-read did not confirm"
    /// so the person knows to update the portal. Both block a move.
    /// </summary>
    public bool PortalCannotReread { get; }

    internal FileComparison(long sourceFiles, long portalFiles, bool matches, string runId, string copyJobId, IReadOnlyList<string>? differences = null, bool portalFilesReread = false, bool portalCannotReread = false)
    {
        PortalCannotReread = portalCannotReread && !portalFilesReread;
        SourceFiles = sourceFiles; PortalFiles = portalFiles; Matches = matches; RunId = runId; CopyJobId = copyJobId;
        Differences = differences ?? Array.Empty<string>();
        PortalFilesReread = portalFilesReread;
    }

    /// <summary>The files are fully confirmed: they match, and either there are none or the portal's side was re-read from the stored bytes.</summary>
    public bool Confirmed => Matches && (PortalFilesReread || (SourceFiles == 0 && PortalFiles == 0));
}

/// <param name="Copy">The copy's result. Its RunId and JobId name the copy every other part has to belong to.</param>
/// <param name="Fingerprint">See <see cref="SourceFingerprint"/>.</param>
/// <param name="Files">The files comparison, always needed. It counts both sides, so a layer without files shows 0 and 0; nothing here is guessed from a separate count.</param>
/// <param name="PortalVersionAfterCopy">The layer's version on the portal read after the photo step and just before the check. The check must have seen the same version.</param>
public sealed record MoveReportInput(
    string LayerName,
    CopyRunResult? Copy,
    PhotoResult? Photos,
    CheckOutcome? Check,
    SourceFingerprint? Fingerprint,
    IReadOnlyList<AcceptedWarning> AcceptedWarnings,
    IReadOnlyList<string> NumberFields,
    FileComparison? Files,
    long? PortalVersionAfterCopy,
    string? TimeZoneChoice = null,
    string? FilesDidNotFinish = null);

public enum MoveVerdict
{
    /// <summary>Every part was compared and matched, and every part belongs to this copy.</summary>
    ProvenEqual,
    /// <summary>Something is missing, differs, was not looked at, or cannot be told. The text says what.</summary>
    NotProven,
}

/// <summary>
/// The text of the move report. The rule behind every line: anything not known to be equal is not a match. A step that did not run, a
/// marker that was not taken, a count that is missing, or a part that belongs to another copy is written as unknown, never as fine.
/// The first line says exactly what matched, with counts, and the next says what was not compared and what the import changed.
/// </summary>
public static class MoveReport
{
    public static MoveVerdict Verdict(MoveReportInput i) => Problems(i).Count == 0 ? MoveVerdict.ProvenEqual : MoveVerdict.NotProven;

    /// <summary>The reasons the move is not proven, in plain words. Empty only when everything holds.</summary>
    public static IReadOnlyList<string> Problems(MoveReportInput i)
    {
        var p = new List<string>();
        var copy = i.Copy;
        if (copy is null) p.Add("The copy has not run.");
        else
        {
            if (!string.IsNullOrWhiteSpace(copy.Warning)) p.Add("The portal said: " + copy.Warning.Trim());
            if (string.IsNullOrWhiteSpace(copy.RunId) || string.IsNullOrWhiteSpace(copy.JobId)) p.Add("The copy has no run or job id, so nothing can be tied to it.");
        }

        // Every part has to name this copy.
        var runId = copy?.RunId;
        var jobId = copy?.JobId;
        bool Ties(string? r, string? j) => !string.IsNullOrWhiteSpace(runId) && !string.IsNullOrWhiteSpace(jobId) && r == runId && j == jobId;

        if (i.Check is null) p.Add("The check has not run.");
        else if (i.Check.Report is null) p.Add("The check did not finish: " + i.Check.DidNotFinish);
        else
        {
            if (!i.Check.Report.AllMatch) p.Add("The check did not show every row matching.");
            if (copy is not null && !Ties(i.Check.RunId, i.Check.CopyJobId)) p.Add("The check is not tied to this copy (it names another run or job, or none).");
            if (i.Check.Report.PortalVersion is not { } seen) p.Add("The check did not record which version of the layer in GratisGIS it saw.");
            else if (i.PortalVersionAfterCopy is not { } after) p.Add("The version of the layer in GratisGIS after the copy was not recorded, so the check cannot be tied to it.");
            else if (seen != after) p.Add("The layer in GratisGIS changed between the copy and the check.");
        }

        switch (Freeze(i))
        {
            case FreezeState.Held: break;
            case FreezeState.Changed: p.Add("The source changed between the copy and the check."); break;
            case FreezeState.OtherRun: p.Add("The source fingerprint was taken for another run."); break;
            default: p.Add("It cannot be told whether the source changed between the copy and the check."); break;
        }

        if (i.Photos is null) p.Add("The photo step has no result.");
        else
        {
            if (copy is not null && !Ties(i.Photos.RunId, i.Photos.CopyJobId)) p.Add("The photo step is not tied to this copy (it names another run or job, or none).");
            if (i.Photos.Notes.Count > 0) p.Add($"{i.Photos.Notes.Count} photo note(s) need a look.");
            if (i.Photos.PersonalOrphansLeft.Count > 0) p.Add($"{i.Photos.PersonalOrphansLeft.Count} file(s) of a person's own were left in place and wait for a decision.");
        }

        // The files themselves are compared, not only reported by the step that sent them.
        if (i.Files is null)
            p.Add("The files were not compared with the files in GratisGIS. Uploading them is not a comparison." + (string.IsNullOrWhiteSpace(i.FilesDidNotFinish) ? "" : " The file check did not finish: " + i.FilesDidNotFinish.Trim()));
        else
        {
            if (copy is not null && !Ties(i.Files.RunId, i.Files.CopyJobId)) p.Add("The file comparison is not tied to this copy (it names another run or job, or none).");
            if (!i.Files.Matches || i.Files.SourceFiles != i.Files.PortalFiles) p.Add("The files in GratisGIS do not match the files of the source by record, count and hash.");
            else if (!i.Files.Confirmed) p.Add(i.Files.PortalCannotReread
                ? "This portal cannot re-read stored files yet. Update the portal; until then the recorded hashes of the files match, but a file lost or damaged since the upload would not be seen."
                : "The recorded hashes of the files match, but the stored files were not confirmed by a re-read, so a file lost or damaged since the upload would not be seen.");
        }

        // What the check itself says about the layer decides what has to be on record.
        if (i.Check?.Report is { } rep)
        {
            if (rep.CheckedFieldCount is null || rep.HasShapes is null || rep.HasDateFields is null) p.Add("The check did not say which fields and shapes it compared.");
            else if (rep.HasDateFields == true && string.IsNullOrWhiteSpace(i.TimeZoneChoice)) p.Add("How times without a zone were read is not recorded, and this layer has date fields.");
        }
        return p;
    }

    private enum FreezeState { Held, Changed, OtherRun, Unknown }

    private static FreezeState Freeze(MoveReportInput i)
    {
        var after = i.Check?.Report?.SourceDigest;
        var before = i.Fingerprint;
        if (before is null || string.IsNullOrEmpty(before.Digest) || string.IsNullOrEmpty(after)) return FreezeState.Unknown;
        if (i.Copy is null || before.RunId != i.Copy.RunId) return FreezeState.OtherRun;
        return string.Equals(before.Digest, after, StringComparison.Ordinal) ? FreezeState.Held : FreezeState.Changed;
    }

    public static IReadOnlyList<string> Lines(MoveReportInput i)
    {
        var l = new List<string>();
        var problems = Problems(i);
        var inv = CultureInfo.InvariantCulture;
        if (problems.Count == 0)
        {
            var rows = i.Check!.Report!.SourceRows;
            var what = new List<string> { $"all {rows.ToString("N0", inv)} rows", $"their values in {i.Check.Report.CheckedFieldCount} checked field(s)" };
            if (i.Check.Report.HasShapes == true) what.Add("their shapes");
            if (i.Files!.SourceFiles > 0) what.Add($"their {i.Files.SourceFiles.ToString("N0", inv)} files");
            l.Add($"Kept {i.LayerName}: {Join(what)} match the source.");
            var left = i.Check.Report.LeftOutFields;
            var changes = ImportChanges(i);
            l.Add("Not compared: " + (left.Count == 0 ? "no fields were left out; the other limits of the check are listed below." : "the fields " + string.Join(", ", left) + "; the other limits of the check are listed below."));
            l.Add(changes.Count == 0 ? "Changed on import: nothing was found." : $"Changed on import: {changes.Count} kind(s), listed below.");
        }
        else
        {
            l.Add($"{i.LayerName}: the move is NOT proven.");
            foreach (var x in problems) l.Add("  - " + x);
        }
        l.Add(i.AcceptedWarnings.Count == 0 ? "Warnings accepted before the copy: none." : $"Warnings accepted before the copy: {i.AcceptedWarnings.Count}, listed below.");

        l.Add("");
        l.Add("The copy");
        if (i.Copy is null) l.Add("  Not run.");
        else
        {
            l.Add($"  {i.Copy.Inserted} row(s) were added to the new layer." + (i.Copy.WasRepeat ? " This was a repeat of an earlier copy into the same layer." : ""));
            if (i.Copy.Resumed) l.Add("  The run was continued from where it had stopped.");
            if (i.Copy.ContinuedEarlierExport) l.Add("  It continued on the export it began with, so the source point and count are the earlier ones.");
        }

        l.Add("");
        l.Add("What the import changes (the check does not see these)");
        var ch = ImportChanges(i);
        if (ch.Count == 0) l.Add("  Nothing was found to change.");
        else l.AddRange(ch.Select(c => "  " + c));
        if (i.TimeZoneChoice is { Length: > 0 } z) l.Add("  Times without a zone were read as: " + z + ".");

        l.Add("");
        l.Add("Warnings accepted before the copy");
        if (i.AcceptedWarnings.Count == 0) l.Add("  None.");
        else foreach (var w in i.AcceptedWarnings) { l.Add("  " + w.Title); if (w.Detail.Length > 0) l.Add("    " + w.Detail); }

        l.Add("");
        l.Add("Photos and other files");
        if (i.Photos is null) l.Add("  Not run.");
        else
        {
            l.Add($"  {i.Photos.Uploaded} uploaded, {i.Photos.AlreadyThere} already there, {i.Photos.StaleRemoved} earlier file(s) of this move removed, {i.Photos.OrphansRemoved} removed because their record is gone.");
            l.AddRange(i.Photos.Notes.Select(n => "  " + n));
            if (i.Photos.PersonalOrphansLeft.Count > 0)
            {
                l.Add($"  {i.Photos.PersonalOrphansLeft.Count} file(s) added by a person on records that are gone from the source were left in place until they are looked at:");
                l.AddRange(i.Photos.PersonalOrphansLeft.Select(o => $"    {o.FileName} ({o.FeatureKey})"));
            }
        }
        l.Add(i.Files is null
            ? "  Files compared with the source: not done."
            : $"  Files compared with the source: {i.Files.SourceFiles:N0} in the source, {i.Files.PortalFiles:N0} in GratisGIS, {(!i.Files.Matches ? "they do NOT match" : i.Files.Confirmed ? "all match by record and hash, and the stored files were re-read" : i.Files.PortalCannotReread ? "their recorded hashes match; this portal cannot re-read stored files yet, so they were not re-read" : "their recorded hashes match; the re-read did not confirm the stored files")}.");
        if (i.Files is not null) l.AddRange(i.Files.Differences.Select(d => "    " + d));

        l.Add("");
        l.Add("The check");
        l.Add("  " + FreezeText(i));
        if (i.Check is null) l.Add("  Not run.");
        else l.AddRange(i.Check.Lines().Select(x => x.Length == 0 ? x : "  " + x));
        return l;
    }

    private static string Join(IReadOnlyList<string> parts) =>
        parts.Count <= 2 ? string.Join(" and ", parts) : string.Join(", ", parts.Take(parts.Count - 1)) + ", and " + parts[^1];

    /// <summary>The import's changes by count, plus the standing statements. These are real differences the hash cannot show.</summary>
    public static IReadOnlyList<string> ImportChanges(MoveReportInput i)
    {
        var l = new List<string>();
        if (i.Check?.Report is { } r) l.AddRange(r.IgnoredByDesign);
        if (i.NumberFields.Count > 0)
            l.Add($"{i.NumberFields.Count} whole number field(s) are stored as numbers: {string.Join(", ", i.NumberFields)}.");
        return l;
    }

    private static string FreezeText(MoveReportInput i) => Freeze(i) switch
    {
        FreezeState.Held => "The source looked the same when it was copied and when it was checked.",
        FreezeState.Changed => "The source is not the same as when it was copied. Something was edited in between: copy again.",
        FreezeState.OtherRun => "The source fingerprint belongs to another run, so it says nothing about this copy.",
        _ => "The source was not fingerprinted both before the copy and at the check, so it cannot be said whether it changed in between. It is not assumed unchanged.",
    };
}
