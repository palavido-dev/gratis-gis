// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <param name="CopyMarker">The digest of the source's rows taken BEFORE the copy read them (same form as <see cref="MarkerDigest.Result"/>). Null when none was taken.</param>
/// <param name="NumberFields">Names of whole number fields, which the portal stores as numbers.</param>
/// <param name="AcceptedWarnings">The titles of the warnings the person accepted before the copy.</param>
public sealed record MoveReportInput(
    string LayerName,
    CopyRunResult? Copy,
    PhotoResult? Photos,
    CheckOutcome? Check,
    string? CopyMarker,
    IReadOnlyList<string> AcceptedWarnings,
    IReadOnlyList<string> NumberFields,
    string? TimeZoneChoice = null);

public enum MoveVerdict
{
    /// <summary>Every step ran, the check matched every row, the source did not move between the copy and the check, and no file was left for a person to decide.</summary>
    ProvenEqual,
    /// <summary>Something is missing, differs, was not looked at, or cannot be told. The text says what.</summary>
    NotProven,
}

/// <summary>
/// The text of the move report. It is built from facts the other steps already hold, and the rule behind every line is the same:
/// anything not known to be equal is not a match. A step that did not run, a marker that was not taken, or a count that is missing
/// is written as unknown, never as fine. "Proven equal" needs every part; one gap makes the whole report "not proven".
/// </summary>
public static class MoveReport
{
    public static MoveVerdict Verdict(MoveReportInput i) => Problems(i).Count == 0 ? MoveVerdict.ProvenEqual : MoveVerdict.NotProven;

    /// <summary>The reasons the move is not proven, in plain words. Empty only when everything holds.</summary>
    public static IReadOnlyList<string> Problems(MoveReportInput i)
    {
        var p = new List<string>();
        if (i.Copy is null) p.Add("The copy has not run.");
        else if (i.Copy.Warning is { Length: > 0 } w) p.Add("The portal said: " + w);
        if (i.Check is null) p.Add("The check has not run.");
        else if (i.Check.Report is null) p.Add("The check did not finish: " + i.Check.DidNotFinish);
        else if (!i.Check.Report.AllMatch) p.Add("The check did not show every row matching.");
        switch (Freeze(i))
        {
            case FreezeState.Held: break;
            case FreezeState.Changed: p.Add("The source changed between the copy and the check."); break;
            default: p.Add("It cannot be told whether the source changed between the copy and the check."); break;
        }
        if (i.Photos is null) p.Add("The photo step has no result.");
        else
        {
            if (i.Photos.Notes.Count > 0) p.Add($"{i.Photos.Notes.Count} photo note(s) need a look.");
            if (i.Photos.PersonalOrphansLeft.Count > 0) p.Add($"{i.Photos.PersonalOrphansLeft.Count} file(s) of a person's own were left in place and wait for a decision.");
        }
        return p;
    }

    private enum FreezeState { Held, Changed, Unknown }

    private static FreezeState Freeze(MoveReportInput i)
    {
        var after = i.Check?.Report?.SourceDigest;
        if (string.IsNullOrEmpty(i.CopyMarker) || string.IsNullOrEmpty(after)) return FreezeState.Unknown;
        return string.Equals(i.CopyMarker, after, StringComparison.Ordinal) ? FreezeState.Held : FreezeState.Changed;
    }

    public static IReadOnlyList<string> Lines(MoveReportInput i)
    {
        var l = new List<string>();
        var problems = Problems(i);
        l.Add(problems.Count == 0
            ? $"{i.LayerName}: the copy in GratisGIS was proven equal to the source."
            : $"{i.LayerName}: the move is NOT proven.");
        foreach (var x in problems) l.Add("  - " + x);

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
        var changes = ImportChanges(i);
        if (changes.Count == 0) l.Add("  Nothing was found to change.");
        else l.AddRange(changes.Select(c => "  " + c));
        if (i.TimeZoneChoice is { Length: > 0 } z) l.Add("  Times without a zone were read as: " + z + ".");

        l.Add("");
        l.Add("Warnings accepted before the copy");
        if (i.AcceptedWarnings.Count == 0) l.Add("  None.");
        else l.AddRange(i.AcceptedWarnings.Select(w => "  " + w));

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

        l.Add("");
        l.Add("The check");
        l.Add("  " + FreezeText(i));
        if (i.Check is null) l.Add("  Not run.");
        else l.AddRange(i.Check.Lines().Select(x => x.Length == 0 ? x : "  " + x));
        return l;
    }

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
        _ => "The source was not fingerprinted both before the copy and at the check, so it cannot be said whether it changed in between. It is not assumed unchanged.",
    };
}
