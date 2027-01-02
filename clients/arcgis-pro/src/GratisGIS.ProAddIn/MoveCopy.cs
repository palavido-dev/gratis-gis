// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: written from the Pro SDK reference without Pro to compile in. Off unless the move gate is opened (see MoveSwitch).
using System.Text.Json;
using ArcGIS.Core.Data;
using ArcGIS.Desktop.Framework.Threading.Tasks;
using ArcGIS.Desktop.Mapping;
using GratisGIS.Client;
using GratisGIS.Client.Move;
using GratisGIS.Client.Publish;

namespace GratisGIS.ProAddIn;

/// <summary>
/// Where the move is switched on. It is off by default. The test build opens it with the environment variable GRATIS_MOVE_ENABLED=1, which
/// only the test thread sets; nothing in the add-in's own settings or menus turns it on.
/// </summary>
internal static class MoveSwitch
{
    public static readonly MoveGate Gate = new(() => Environment.GetEnvironmentVariable("GRATIS_MOVE_ENABLED") == "1");
}

/// <summary>
/// Copies one checked layer to a new private GratisGIS layer. Every rule that can refuse is in the tested library (<see cref="MoveFlow"/>,
/// <see cref="MoveStart"/>, <see cref="CopyScreen"/>, <see cref="MoveSizes"/>); this class only reads Pro and the portal and shows windows.
/// It only reads the source. It never switches a map layer.
/// </summary>
internal static class MoveCopy
{
    // Layers being copied right now, by layer address. It outlives a row, so "Check again" (a new row) cannot start a second copy of the same layer.
    private static readonly HashSet<string> Running = new(StringComparer.Ordinal);
    private static readonly HttpClient Http = new() { Timeout = TimeSpan.FromMinutes(30) };

    private static string Folder(string name) => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "GratisGIS", "ArcGISPro", name);

    // The portal layer made for a source layer is remembered (item and layer ids and the title, nothing secret) so that a second try continues into it
    // instead of making another. It is kept per portal, person and source.
    private static string TargetsFile => Path.Combine(Folder("copyruns"), "targets.json");
    internal sealed record Remembered(string ItemId, string LayerId, string Title);

    private static Dictionary<string, Remembered> LoadTargets()
    {
        try { return File.Exists(TargetsFile) ? JsonSerializer.Deserialize<Dictionary<string, Remembered>>(File.ReadAllText(TargetsFile)) ?? new() : new(); }
        catch (Exception) { return new(); }
    }

    // What a verified copy leaves behind for the switch: the run, the source's digest as the check saw it, and where the portal layer is. Nothing secret.
    internal sealed record VerifiedCopy(string ItemId, string LayerId, string Title, string RunId, string Digest, string VerifiedAt);
    internal static string VerifiedFile => Path.Combine(Folder("copyruns"), "verified.json");

    internal static Dictionary<string, VerifiedCopy> LoadVerified()
    {
        try { return File.Exists(VerifiedFile) ? JsonSerializer.Deserialize<Dictionary<string, VerifiedCopy>>(File.ReadAllText(VerifiedFile)) ?? new() : new(); }
        catch (Exception) { return new(); }
    }

    private static void SaveVerified(string key, VerifiedCopy v)
    {
        try
        {
            var all = LoadVerified();
            all[key] = v;
            Directory.CreateDirectory(Path.GetDirectoryName(VerifiedFile)!);
            File.WriteAllText(VerifiedFile, JsonSerializer.Serialize(all));
        }
        catch (Exception) { /* without this the switch is refused ("no record of a verified copy"), never guessed */ }
    }

    internal static string KeyFor(PortalClient client, string userId, string sourceIdentity) => CopyRunner.NormalizePortal(client.PortalUrl) + "|" + userId + "|" + sourceIdentity;
    internal static Remembered? TargetFor(string key) => LoadTargets().TryGetValue(key, out var r) ? r : null;

    private static void ForgetTarget(string key)
    {
        try
        {
            var all = LoadTargets();
            if (all.Remove(key)) File.WriteAllText(TargetsFile, JsonSerializer.Serialize(all));
        }
        catch (Exception) { }
    }

    private static void SaveTarget(string key, MoveTargetLayer t)
    {
        try
        {
            var all = LoadTargets();
            all[key] = new Remembered(t.ItemId, t.LayerId, t.Title);
            Directory.CreateDirectory(Path.GetDirectoryName(TargetsFile)!);
            File.WriteAllText(TargetsFile, JsonSerializer.Serialize(all));
        }
        catch (Exception) { /* a target that is not remembered means the next try makes a new layer, which the person can delete; it never corrupts a copy */ }
    }

    /// <summary>The Check screen's state for this row, as the one value the Copy screen takes. Acceptances carry only for warnings that belong to this exact result.</summary>
    internal static CopyScreenInputs ScreenFor(LayerRow row)
    {
        var screen = new CheckScreen();
        screen.Show(row.Result);
        foreach (var key in row.Choices.AcceptedNotes.Keys) screen.SetAccepted(key, true);
        return new CopyScreenInputs(row.LayerName, null, screen.Snapshot(), false);
    }

    /// <summary>Why the button is off, or null when it can be pressed. The same rules the start checks again.</summary>
    public static string? WhyNot(LayerRow row) =>
        CopyScreen.Buttons(ScreenFor(row), MoveSwitch.Gate) is { CanStart: false } b ? b.WhyNotStart : ChoiceGuard.Why(row.Choices, row.LayerName);

    public static async Task RunAsync(LayerRow row)
    {
        var client = GratisModule.Current.Session.Client;
        if (client is null) { GgUi.Tell("Sign in first", "Sign in to GratisGIS, then copy the layer."); return; }
        var screen = ScreenFor(row);
        if (CopyScreen.Buttons(screen, MoveSwitch.Gate) is { CanStart: false } off) { GgUi.Tell("Not ready to copy", off.WhyNotStart ?? "The copy cannot start."); return; }
        if (ChoiceGuard.Why(row.Choices, row.LayerName) is { } held) { GgUi.Tell("Not ready to copy", held); return; }
        ProSourceLayer checkSource; OffsetWriter? checkOffsets; bool checkHasDates;
        try { (checkSource, checkOffsets, checkHasDates) = await PrepareSourceAsync(row); }
        catch (Exception ex) { GgUi.Tell("Not ready to copy", "The layer could not be read for the check that follows the copy: " + ex.Message, "Nothing was copied."); return; }

        // A layer whose attachment table cannot be read stays where it is: the copy would not know what it leaves behind.
        var (attachFacts, attachRead) = await QueuedTask.Run(() =>
        {
            using var fc = row.Layer.GetFeatureClass();
            var (facts, read, _) = MoveCheckReader.ReadAttachments(fc);
            return (facts, read);
        });
        if (!attachRead) { GgUi.Tell("The attachments could not be read", "This layer stays where it is.", "The copy would not know which files it leaves behind."); return; }
        var hasAttachments = attachFacts is { Count: > 0 };

        if (!GgUi.Ask($"Copy {row.LayerName} to GratisGIS?", "This makes a new private layer in GratisGIS, with its photos. Your SDE data is only read, never changed.",
                "The layer is exported to a temporary file geodatabase in WGS84, checked against the source, sent to the portal and copied in one step. If the free space, the portal's storage or the upload limit cannot be read, nothing starts.",
                "Copy", "Not now")) return;

        var dialog = new ArcGIS.Desktop.Framework.Threading.Tasks.ProgressDialog($"Copying {row.LayerName}", "Copy stopped. Your SDE data was not changed.", 100, true);
        var source = new ArcGIS.Desktop.Framework.Threading.Tasks.CancelableProgressorSource(dialog);
        dialog.Show();
        var progress = new Progress<(double Fraction, string Message)>(p => { source.Progressor.Value = (uint)Math.Clamp(p.Fraction * 100, 0, 100); source.Progressor.Message = p.Message; });
        // Marked running only once nothing between here and the try can throw, so the mark is always taken off in the finally.
        lock (Running) { if (!Running.Add(row.Layer.URI)) { dialog.Hide(); GgUi.Tell("This layer is already being copied", "Wait for that copy to finish."); return; } }
        string? key = null;
        try
        {
            var ct = source.Progressor.CancellationToken;
            var me = await new UsersApi(client).MeAsync(ct);
            if (string.IsNullOrWhiteSpace(me.Id)) throw new PortalException("The portal did not say who is signed in, so the copy cannot be recorded. Nothing was copied.");
            var runner = new CopyRunner(client, new MoveApi(client), new CopyJobs(client),
                (path, p, c) => new ResumableUploader(client, new HttpPartPutter(Http), new FileUploadMemory(UploadMemoryPath.Default())).UploadAsync(path, p, c),
                new FileCopyRunMemory(Folder("copyruns")), me.Id);
            var defs = await ProSourceExporter.ReadFieldDefinitionsAsync(row.Layer);
            var identity = await LayerExport.SourceIdentityAsync(row.Layer) ?? row.Layer.URI;
            key = CopyRunner.NormalizePortal(client.PortalUrl) + "|" + me.Id + "|" + identity;
            MoveTargetLayer? existing = LoadTargets().TryGetValue(key, out var r0) ? new MoveTargetLayer(r0.ItemId, r0.LayerId, r0.Title) : null;
            var estimate = await ProSourceExporter.EstimateBytesAsync(row.Layer);
            var attach = new ProAttachmentSource(row.Layer);
            long? attachBytes = hasAttachments ? await attach.TotalBytesAsync(ct) : 0;
            var photoNotes = new List<string>();
            string? fingerprint = null;      // the source's digest, taken before anything is sent
            PhotoResult? photoResult = null;

            var result = await MoveFlow.RunAsync(MoveSwitch.Gate, screen,
                c => ProSourceExporter.RunSchemaAsync(row.Layer, c),
                async (schema, c) => { var t = await MoveTarget.CreateAsync(client, schema.ZipPath, schema.ClassName, row.LayerName, defs, c); SaveTarget(key, t); return t; },
                c => ProSourceExporter.RunAsync(row.Layer, progress, c, row.Choices.DatumStep),
                (target, export, c) => MoveStart.StartAsync(MoveSwitch.Gate, runner, screen,
                    new CopyRunRequest(target.ItemId, target.LayerId, export.ZipPath, export.ClassName, "GlobalID", export.Rows, export.SourcePoint),
                    cc => ReadSizesAsync(client, new FileInfo(export.ZipPath).Length, attachBytes, export.ZipPath, cc), progress,
                    // The files go across after the rows are in and before the copy is recorded as done. Started again, they continue from what the portal holds.
                    hasAttachments ? async (runId, jobId, cc) =>
                    {
                        var pr = await new PhotoMover(new AttachmentApi(client, new HttpPartPutter(Http)), new MoveApi(client))
                            .RunAsync(new PhotoRequest(target.ItemId, target.LayerId, runId, jobId), attach, progress, cc);
                        photoResult = pr;
                        photoNotes.AddRange(pr.Notes);
                        if (pr.PersonalOrphansLeft.Count > 0) photoNotes.Add($"{pr.PersonalOrphansLeft.Count} files that people added in GratisGIS to features no longer in the source were left in place.");
                    } : null,
                    c,
                    // A file over the portal's attachment limit is found before anything is copied, never after the rows were replaced.
                    async cc =>
                    {
                        // The source's fingerprint, before any row is sent: the check afterwards must see the same digest.
                        fingerprint = await CheckRun.SourceDigestAsync(checkSource, checkSource.Plan.Kinds, checkSource.HasShapes ? ExportGrid : null, checkOffsets, cc);
                        if (!hasAttachments) return;
                        // The files are listed and hashed once here. The table's own size column can be 0 or stale (tables loaded by scripts), so the real lengths
                        // are summed and the sizes are checked again with them, before anything is copied.
                        var files = await attach.ListAsync(cc);
                        // A file that could not be read has no hash: found here, before the rows are replaced, not by the photo step after.
                        var unreadable = files.Where(f => f.Sha256 is null).ToList();
                        if (unreadable.Count > 0)
                            throw new PhotosStoppedException(unreadable.Take(10).Select(f => $"Record {f.ObjectId}: the file {f.FileName} could not be read from the source. Nothing was copied.")
                                .Concat(unreadable.Count > 10 ? new[] { $"And {unreadable.Count - 10} more files that could not be read." } : Array.Empty<string>()).ToList()) { BeforeAnythingCopied = true };
                        await PhotoMover.PreflightAsync(new OneListing(files), AttachmentLimit.For(GratisModule.Current.Session.Info), cc);
                        await MoveStart.SizeGate(c2 => ReadSizesAsync(client, new FileInfo(export.ZipPath).Length, files.Sum(f => f.SizeBytes), export.ZipPath, c2))(cc);
                    }),
                existing, ct,
                // The same sizes against the estimate, before anything is exported or made: a layer that cannot fit is turned away at once.
                EarlySizes(client, estimate, attachBytes));

            // The check of what was copied, in the same run: rows and shapes, then the files, then the report. Only a report that proves the copy equal records it as verified.
            VerifyResult? verified = null; string? verifyFailure = null;
            try
            {
                source.Progressor.Message = "Checking the copy against the source";
                var copyId = new CopyIdentity(result.Copy.RunId, result.Copy.JobId ?? "");
                var photos = photoResult ?? (hasAttachments ? null : new PhotoResult(0, 0, Array.Empty<string>(), 0, 0, Array.Empty<LedgerEntry>()) { RunId = result.Copy.RunId, CopyJobId = result.Copy.JobId });
                if (photos is not null && fingerprint is not null && !string.IsNullOrWhiteSpace(result.Copy.JobId))
                {
                    var kinds = checkSource.Plan.Kinds;
                    var accepted = row.Choices.AcceptedNotes.Values.Select(t => new AcceptedWarning(t, t)).ToList();
                    var numbers = kinds.Where(k => k.Value is HashKind.Int or HashKind.Double).Select(k => k.Key).ToList();
                    verified = await MoveVerify.RunAsync(MoveSwitch.Gate,
                        new VerifyInputs(row.LayerName, result.Target.ItemId, result.Target.LayerId, result.Copy, photos, new SourceFingerprint(result.Copy.RunId, fingerprint), accepted, numbers,
                            checkHasDates ? "UTC (the copy applies no time zone of its own)" : null),
                        async c => (long?)(await new RowHashClient(client).FieldsAsync(result.Target.ItemId, result.Target.LayerId, kinds, c)).SyncVersion,
                        c => RunCheckAsync(row, client, result.Target.ItemId, result.Target.LayerId, checkSource, checkOffsets, copyId, c),
                        c => new FileCheck(new AttachmentApi(client, new HttpPartPutter(Http))).RunAsync(attach, result.Target.ItemId, result.Target.LayerId, copyId, c),
                        (summary, c) => new MoveApi(client).StepAsync(result.Target.ItemId, result.Target.LayerId, MoveState.Verified, MoveState.Copied, result.Copy.RunId, summary: summary, ct: c),
                        ct);
                    if (verified is { Recorded: true } && key is not null)
                        SaveVerified(key, new VerifiedCopy(result.Target.ItemId, result.Target.LayerId, result.Target.Title, result.Copy.RunId, fingerprint, DateTimeOffset.UtcNow.ToString("o")));
                }
                else verifyFailure = "The copy did not give what the check needs (the photo step's result, the source fingerprint or the copy job), so it was not checked.";
            }
            catch (Exception ex) { verifyFailure = ex.Message.Length > 0 ? ex.Message : "something went wrong"; }

            dialog.Hide();
            var notes = result.TargetNotes.Count == 0 ? null : string.Join("\n", result.TargetNotes);
            var head = verified is { Recorded: true } ? $"{row.LayerName} was copied and verified"
                : verified is { Verdict: MoveVerdict.ProvenEqual } ? $"{row.LayerName} was copied and matches, but could not be recorded as verified"
                : $"{row.LayerName} was copied, and is not proven equal yet";
            var sentence = verified is { Recorded: true }
                ? $"{result.Rows:N0} features are in a new private GratisGIS layer and every one matches the source. Your SDE data was not changed and this map still uses it."
                : $"{result.Rows:N0} features are in a new private GratisGIS layer. Your SDE data was not changed and this map still uses it. The layer stays copied, not verified.";
            var why = verified is null ? "The check after the copy did not finish: " + verifyFailure
                : verified.Recorded ? "" : verified.RecordFailure is { } rf ? "The portal did not take the verified step: " + rf : string.Join("\n", verified.Problems);
            GgUi.Tell(head, sentence,
                (result.Copy.Warning is { Length: > 0 } w ? w + "\n" : "") + (notes ?? "") + (photoNotes.Count > 0 ? "\n" + string.Join("\n", photoNotes) : "")
                + (why.Length > 0 ? "\n" + why : "") + (verified is not null ? "\n" + string.Join("\n", verified.ReportLines) : ""));
        }
        catch (Exception ex)
        {
            dialog.Hide();
            // A remembered layer that the portal no longer has, or that this person may no longer change, is forgotten so the next try makes a new one.
            if (key is not null && ex is MoveFlowException { InnerException: PortalException { StatusCode: 403 or 404 } }) ForgetTarget(key);
            var m = CopyScreen.Explain(ex);
            if (m.Kind == MessageKind.Info) GgUi.Tell(m.Text, m.NextStep ?? "");
            else GgUi.Tell("The copy did not finish", m.Text, m.NextStep);
        }
        finally { lock (Running) Running.Remove(row.Layer.URI); (source as IDisposable)?.Dispose(); (dialog as IDisposable)?.Dispose(); }
    }

    /// <summary>
    /// The grid of the export. The export is WGS84 written by Pro into a new file geodatabase, and the probe logs of State Plane and WGS84 layers both show this
    /// grid (origin -400, -400 and a resolution of 1E-09 degrees). The check refuses nothing on its own if Pro ever wrote another: the vertices would not land on it and
    /// every shape would read as "cannot compare".
    /// </summary>
    internal static readonly Grid ExportGrid = new(-400, -400, 1e-9);

    /// <summary>
    /// Compares a copied layer with its source, row by row, and shows the result. Read only on both sides: nothing is recorded as verified here, so a match
    /// or a mismatch changes nothing on the portal or in the source.
    /// </summary>
    public static async Task CheckAsync(LayerRow row)
    {
        if (!MoveSwitch.Gate.IsOn) return;
        var client = GratisModule.Current.Session.Client;
        if (client is null) { GgUi.Tell("Sign in first", "Sign in to GratisGIS, then check the copy."); return; }
        if (ChoiceGuard.Why(row.Choices, row.LayerName) is { } held) { GgUi.Tell("Not ready to check", held); return; }
        var dialog = new ArcGIS.Desktop.Framework.Threading.Tasks.ProgressDialog($"Checking {row.LayerName}", "The check was stopped. Nothing was changed.", 100, true);
        var ps = new ArcGIS.Desktop.Framework.Threading.Tasks.CancelableProgressorSource(dialog);
        try
        {
            var ct = ps.Progressor.CancellationToken;
            var me = await new UsersApi(client).MeAsync(ct);
            var identity = await LayerExport.SourceIdentityAsync(row.Layer) ?? row.Layer.URI;
            var key = CopyRunner.NormalizePortal(client.PortalUrl) + "|" + me.Id + "|" + identity;
            if (!LoadTargets().TryGetValue(key, out var target)) { GgUi.Tell("This layer has not been copied", "Copy it first, then check the copy."); return; }
            var saved = new FileCopyRunMemory(Folder("copyruns")).Load($"{me.Id}|{target.ItemId}|{target.LayerId}");
            if (saved is null || string.IsNullOrWhiteSpace(saved.JobId)) { GgUi.Tell("There is no finished copy to check", "The copy of this layer did not finish, or its notes are gone. Copy it again, then check."); return; }
            var state = await new MoveApi(client).GetAsync(target.ItemId, target.LayerId, ct);
            if (state.State is not (MoveState.Copied or MoveState.Verified) || state.RunId != saved.RunId)
            { GgUi.Tell("The copy is not finished", "The portal does not show this run as copied. Finish the copy first, then check it."); return; }
            if (!GgUi.Ask($"Check the copy of {row.LayerName}?", ComparisonReport.AskNoEdits, "The check reads every row of the source and of the copy and compares them. It changes nothing in either.", "Check", "Not now")) return;

            dialog.Show();
            var (source, offsets, hasDates) = await PrepareSourceAsync(row);
            var outcome = await RunCheckAsync(row, client, target.ItemId, target.LayerId, source, offsets, new CopyIdentity(saved.RunId, saved.JobId!), ct);
            dialog.Hide();
            var lines = outcome.Lines().ToList();
            if (hasDates) lines.Insert(0, "Dates and times were read as UTC, because the copy applies no time zone of its own. This is a reading of the check, not a choice you made.");
            if (outcome.Report is { } rep) lines.AddRange(rep.NotPartOfCheck());
            var ok = outcome.Report?.AllMatch == true;
            GgUi.Tell(ok ? $"The copy of {row.LayerName} matches the source" : outcome.Report is null ? "The check did not finish" : "The check found differences", ok ? "Every row matches. Nothing was recorded." : "Nothing was recorded.", string.Join("\n", lines));
        }
        catch (Exception ex)
        {
            dialog.Hide();
            GgUi.Tell("The check did not finish", ex.Message.Length > 0 ? ex.Message : "Something went wrong.", "Nothing was changed in the source or in GratisGIS.");
        }
        finally { (ps as IDisposable)?.Dispose(); (dialog as IDisposable)?.Dispose(); }
    }

    /// <summary>
    /// The source as the check reads it. The copy applies no time zone to dates (the export writes them as Pro holds them), so the check reads them as UTC. If the portal holds the
    /// same instants the rows match; if it holds anything else they read as different, never as equal. The report says so, because it is a reading, not a finding about the data.
    /// </summary>
    private static async Task<(ProSourceLayer Source, OffsetWriter? Offsets, bool HasDates)> PrepareSourceAsync(LayerRow row)
    {
        var notCarried = (await ProSourceExporter.ReadFieldDefinitionsAsync(row.Layer)).Where(d => d.Drop).Select(d => d.Name).ToList();
        var source = await ProSourceLayer.CreateAsync(row.Layer, ExportGrid, row.Choices.DatumStep, notCarried);
        var hasDates = source.Plan.Kinds.Values.Any(k => k is HashKind.DateTime or HashKind.OffsetDateTime);
        return (source, hasDates ? new OffsetWriter(TimeZoneInfo.Utc) : null, hasDates);
    }

    /// <summary>One check of a copy against its source. Rows whose shape hashes differ are settled vertex by vertex: the source read with the same datum step as the export, the portal's shapes as stored.</summary>
    private static async Task<CheckOutcome> RunCheckAsync(LayerRow row, PortalClient client, string itemId, string layerId, ProSourceLayer source, OffsetWriter? offsets, CopyIdentity copy, CancellationToken ct)
    {
        FeatureClass? fc = null;
        try
        {
            IShapeChecker? shapes = null;
            if (source.HasShapes)
            {
                fc = await QueuedTask.Run(() => row.Layer.GetFeatureClass());
                var reader = await ProShapeReader.CreateAsync(fc, source.Transformation);
                var exportName = source.Transformation is null ? ShapeTransformation.None : ProShapeReader.Identify(source.Transformation);
                shapes = new ShapeFallback(reader, new PortalShapeReader(client, itemId, layerId), ShapeCompare.Degrees, 0.01, exportName);
            }
            return await new CheckRun(new RowHashClient(client)).RunAsync(source, itemId, layerId, source.Plan.Kinds, source.HasShapes ? ExportGrid : null, offsets, shapes, copy, ct);
        }
        finally { if (fc is not null) await QueuedTask.Run(() => fc.Dispose()); }
    }

    /// <summary>A listing already read, handed to the preflight so the files are not hashed twice. It reads nothing else.</summary>
    private sealed class OneListing(IReadOnlyList<SourceAttachment> files) : IAttachmentSource
    {
        public Task<IReadOnlyList<SourceAttachment>> ListAsync(CancellationToken ct) => Task.FromResult(files);
        public Task<byte[]> ReadAsync(SourceAttachment file, CancellationToken ct) => throw new NotSupportedException();
        public Task<IReadOnlySet<string>> LiveFeatureKeysAsync(CancellationToken ct) => throw new NotSupportedException();
    }

    /// <summary>The sizes checked against the estimate, before anything is exported. A stop here says the export's size is an estimate; the real size is checked again at the copy.</summary>
    private static Func<CancellationToken, Task> EarlySizes(PortalClient client, long? estimate, long? attachBytes) => async ct =>
    {
        try { await MoveStart.SizeGate(c => ReadSizesAsync(client, estimate, attachBytes, Path.GetTempPath(), c))(ct).ConfigureAwait(false); }
        catch (MoveSizesException e)
        {
            throw new MoveSizesException(e.Stops.Select(x => new SizeFinding(x.Code, x.Stops, x.Message + " (The size of the export is an estimate at this point; it is checked again with the real size.)")).ToList());
        }
    };

    /// <summary>Every size read now, each one null when it could not be read (which stops the copy). The export's own size is the file just made.</summary>
    private static async Task<SizeFacts> ReadSizesAsync(PortalClient client, long? exportBytes, long? attachmentBytes, string pathOnDrive, CancellationToken ct)
    {
        long? free = null, limit = null;
        var quota = QuotaFacts.Unread;
        try
        {
            var root = Path.GetPathRoot(Path.GetFullPath(pathOnDrive));
            if (!string.IsNullOrEmpty(root)) free = new DriveInfo(root).AvailableFreeSpace;
        }
        catch (Exception) { }
        try
        {
            var r = await client.JsonAsync(HttpMethod.Get, "/storage-limits", null, null, ct).ConfigureAwait(false);
            if (r.ValueKind == JsonValueKind.Object)
            {
                if (r.TryGetProperty("maxUploadBytes", out var m) && m.ValueKind == JsonValueKind.Number && m.TryGetInt64(out var mb)) limit = mb;
                if (r.TryGetProperty("quotaFreeBytes", out var q))
                {
                    if (q.ValueKind == JsonValueKind.Null) quota = QuotaFacts.NoQuota;
                    else if (q.ValueKind == JsonValueKind.Number && q.TryGetInt64(out var qb)) quota = QuotaFacts.Free(qb);
                }
            }
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception) { }
        return new SizeFacts(exportBytes, attachmentBytes, limit, free, quota);
    }
}
