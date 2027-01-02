// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

// ====================================================================================================
// After a copy: the check of rows, the check of files, the report, and only when the report says the copy is proven equal, the step that records
// it as verified. Every part is a delegate the Pro add-in supplies, so each rule here is tested without Pro. Nothing here changes the source.
// ====================================================================================================

/// <param name="Photos">The photo step's result. For a layer with no attachment table to read from, the caller gives an empty result tied to the same run and job; never null.</param>
public sealed record VerifyInputs(
    string LayerName, string ItemId, string LayerId, CopyRunResult Copy, PhotoResult Photos, SourceFingerprint Fingerprint,
    IReadOnlyList<AcceptedWarning> Accepted, IReadOnlyList<string> NumberFields, string? TimeZoneChoice);

/// <param name="Recorded">True only when the portal took the verified step. A verdict of proven with a failed record is not verified.</param>
public sealed record VerifyResult(MoveVerdict Verdict, IReadOnlyList<string> Problems, IReadOnlyList<string> ReportLines, bool Recorded, string? RecordFailure);

public static class MoveVerify
{
    public static async Task<VerifyResult> RunAsync(
        MoveGate gate, VerifyInputs i,
        Func<CancellationToken, Task<long?>> portalVersion,
        Func<CancellationToken, Task<CheckOutcome>> check,
        Func<CancellationToken, Task<FileCheckOutcome>> files,
        Func<MoveSummary, CancellationToken, Task> recordVerified,
        CancellationToken ct = default)
    {
        gate.Require();
        // The layer's version as the portal holds it after the photo step and just before the check: the check must have seen this same version.
        long? version = null;
        try { version = await portalVersion(ct).ConfigureAwait(false); } catch (OperationCanceledException) { throw; } catch (Exception) { }
        var outcome = await check(ct).ConfigureAwait(false);
        var fileOutcome = await files(ct).ConfigureAwait(false);

        var input = new MoveReportInput(i.LayerName, i.Copy, i.Photos, outcome, i.Fingerprint, i.Accepted, i.NumberFields,
            fileOutcome.Comparison, version, i.TimeZoneChoice, fileOutcome.DidNotFinish);
        var problems = MoveReport.Problems(input);
        var lines = MoveReport.Lines(input);
        if (MoveReport.Verdict(input) != MoveVerdict.ProvenEqual) return new VerifyResult(MoveVerdict.NotProven, problems, lines, false, null);

        // Proven: the portal is told how many rows were compared and that none differed. A failure to say so leaves the layer copied, not verified.
        var rows = outcome.Report!.SourceRows;
        try
        {
            await recordVerified(new MoveSummary(rows, 0, RowHash.Spec.ToString()), ct).ConfigureAwait(false);
            return new VerifyResult(MoveVerdict.ProvenEqual, problems, lines, true, null);
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception ex)
        {
            return new VerifyResult(MoveVerdict.ProvenEqual, problems, lines, false, ex.Message.Length > 0 ? ex.Message : "the portal did not take the step");
        }
    }
}
