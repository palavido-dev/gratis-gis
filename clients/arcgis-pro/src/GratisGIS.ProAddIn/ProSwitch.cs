// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: written from the Pro SDK reference without Pro to compile in. Off unless the move gate is opened (see MoveSwitch).
using System.Text.Json;
using ArcGIS.Core.CIM;
using ArcGIS.Desktop.Core;
using ArcGIS.Desktop.Framework.Threading.Tasks;
using ArcGIS.Desktop.Mapping;
using GratisGIS.Client;
using GratisGIS.Client.Move;

namespace GratisGIS.ProAddIn;

/// <summary>
/// Switches one map layer from its SDE source to the verified GratisGIS copy. It changes this project's map only: nothing is written to SDE or to the
/// portal's data, and the old connection is saved and read back first. The plan's own rules decide whether it may go ahead (<see cref="SwitchPlans"/>), and
/// <see cref="SwitchExecutor"/> enforces them again. Only a copy the add-in itself verified, in this PC's notes, and whose source is unchanged since, can be switched.
/// A layer with a definition query is switched only when the query is rewritten with the copy's field names and both sides show the same rows with it
/// (<see cref="QueryProofBuilder"/>). Switching back (<see cref="SwitchBackAsync"/>) uses the saved old connection and is refused when the copy has been edited.
/// </summary>
internal static class ProSwitch
{
    private static string Folder => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "GratisGIS", "ArcGISPro", "switch");

    /// <summary>The test build answers the database administrator's read-only question with this setting. On a real layer it is a question for a person, never a default.</summary>
    private static bool TestDbaConfirmed => Environment.GetEnvironmentVariable("GRATIS_MOVE_TEST_DBA_READONLY") == "1";

    // What a switch leaves behind so it can be undone: where the old connection was saved and where the portal layer is. Kept per map layer. Nothing secret.
    internal sealed record SwitchedLayer(string ItemId, string LayerId, string Title, string RunId, string ServiceUrl, int Number, string SavedFile, string DefinitionQuery, string LayerName);
    private static byte[] Protect(byte[] b) => System.Security.Cryptography.ProtectedData.Protect(b, null, System.Security.Cryptography.DataProtectionScope.CurrentUser);
    private static byte[] Unprotect(byte[] b) => System.Security.Cryptography.ProtectedData.Unprotect(b, null, System.Security.Cryptography.DataProtectionScope.CurrentUser);
    private static string SwitchedFile => Path.Combine(Folder, "switched.json");

    private static Dictionary<string, SwitchedLayer> LoadSwitched()
    {
        try { return File.Exists(SwitchedFile) ? JsonSerializer.Deserialize<Dictionary<string, SwitchedLayer>>(File.ReadAllText(SwitchedFile)) ?? new() : new(); }
        catch (Exception) { return new(); }
    }

    private static void SaveSwitched(string layerUri, SwitchedLayer v)
    {
        // Written only after the switch was recorded. If this cannot be written the layer stays switched and switching back is refused with a reason, never guessed.
        var all = LoadSwitched();
        all[layerUri] = v;
        Directory.CreateDirectory(Folder);
        File.WriteAllText(SwitchedFile, JsonSerializer.Serialize(all));
    }

    private static void ForgetSwitched(string layerUri)
    {
        try { var all = LoadSwitched(); if (all.Remove(layerUri)) File.WriteAllText(SwitchedFile, JsonSerializer.Serialize(all)); } catch (Exception) { }
    }

    private static CIMDataConnection ServiceConnection(SwitchedLayer s) => new CIMStandardDataConnection
    {
        WorkspaceConnectionString = "URL=" + s.ServiceUrl,
        WorkspaceFactory = WorkspaceFactory.FeatureService,
        Dataset = s.Number.ToString(),
        DatasetType = esriDatasetType.esriDTFeatureClass,
    };

    /// <summary>
    /// Points a switched layer back at its old SDE source, from the connection saved when it was switched. Allowed only when the layer still points at the GratisGIS copy, the portal
    /// still says switched for this run, and nobody has edited the copy since (the portal's version is the version of the copy). Edits made in GratisGIS cannot be exported yet,
    /// so with edits the switch back is refused and the layer stays as it is. It changes this project's map only: nothing is written to SDE or to the portal's data.
    /// </summary>
    public static async Task SwitchBackAsync(LayerRow row)
    {
        if (!MoveSwitch.Gate.IsOn) return;
        var client = GratisModule.Current.Session.Client;
        if (client is null) { GgUi.Tell("Sign in first", "Sign in to GratisGIS, then switch the layer back."); return; }
        try
        {
            var ct = CancellationToken.None;
            if (!LoadSwitched().TryGetValue(row.Layer.URI, out var sw))
            { GgUi.Tell("This layer was not switched by this add-in", "There is no saved old connection for it on this computer, so it cannot be switched back from here. Nothing was changed."); return; }
            var points = await QueuedTask.Run(() => row.Layer.GetDataConnection() is CIMStandardDataConnection d && d.WorkspaceConnectionString.Contains(sw.ServiceUrl, StringComparison.OrdinalIgnoreCase));
            if (!points) { GgUi.Tell("This layer no longer uses the GratisGIS copy", "It was pointed somewhere else since the switch, so nothing was changed."); return; }

            var api = new MoveApi(client);
            var state = await api.GetAsync(sw.ItemId, sw.LayerId, ct);
            var facts = await api.FactsAsync(sw.ItemId, sw.LayerId, ct);
            var now = (await new RowHashClient(client).FieldsAsync(sw.ItemId, sw.LayerId, null, ct)).SyncVersion;
            // No edits only when the portal's version is the version of the copy and nothing was added to the files. Anything else is not "no edits".
            var edits = facts?.CopyPoint is { } cp && cp.SyncVersion == now && cp.AttachmentEdits == 0
                ? EditsSinceMove.FromHistory(false, 0, 0, 0, 0, 0) : EditsSinceMove.Unknown;
            var plan = SwitchPlans.ForSwitchBack(sw.LayerName, state.RunId == sw.RunId ? state.State : null, edits, File.Exists(sw.SavedFile), null, DateTimeOffset.UtcNow);
            if (!plan.Allowed) { GgUi.Tell($"{sw.LayerName} cannot be switched back yet", plan.Blocks.FirstOrDefault() ?? plan.Summary, string.Join("\n", plan.Blocks)); return; }
            if (!edits.IsNone)
            { GgUi.Tell("The layer in GratisGIS has changed since the copy", "Switching back now would lose the edits made in GratisGIS, and sending them back to SDE is not built in this version. The layer stays as it is. The number of edits is not available yet. Nothing was changed."); return; }

            // The old connection, read back from the file it was saved to. A file that cannot be read means nothing is changed.
            var oldJson = SavedConnection.Read(await File.ReadAllTextAsync(sw.SavedFile, ct), Unprotect);
            if (string.IsNullOrWhiteSpace(oldJson)) { GgUi.Tell("The saved old connection could not be opened", "It can only be opened by the same Windows account on the same PC that switched the layer. Nothing was changed.", sw.SavedFile); return; }
            var oldConn = CIMObject.FromJson(oldJson) as CIMDataConnection;
            if (oldConn is null) { GgUi.Tell("The saved old connection could not be read", "Nothing was changed.", sw.SavedFile); return; }

            if (!GgUi.Ask($"Switch {sw.LayerName} back to SDE?", plan.Summary, string.Join("\n", plan.Steps.Select(s => "• " + s.Text).Concat(plan.Warnings).Append("• Switching back works from the same Windows account on the same PC that switched the layer.")), "Switch back", "Not now")) return;

            var nowFile = Path.Combine(Folder, $"{sw.ItemId}-{sw.LayerId}-copy-{DateTime.UtcNow:yyyyMMddHHmmss}.json");
            string? nowText = null;
            CIMDataConnection? current = null;
            var actions = new SwitchActions(
                SaveOldConnection: async c =>
                {
                    // What the layer points at now (the GratisGIS copy) is kept too, so the switch back can itself be undone.
                    current = await QueuedTask.Run(() => row.Layer.GetDataConnection());
                    Directory.CreateDirectory(Folder);
                    nowText = SavedConnection.Build(sw.LayerName, row.Layer.URI, current?.ToJson() ?? "", null, DateTimeOffset.UtcNow, Protect);
                    await File.WriteAllTextAsync(nowFile, nowText, c);
                },
                ReadBackOldConnection: async c => current is not null && nowText is not null && string.Equals(await File.ReadAllTextAsync(nowFile, c), nowText, StringComparison.Ordinal) && SavedConnection.Read(nowText, Unprotect) == current.ToJson(),
                PortalStateStillAllows: async c => (await api.GetAsync(sw.ItemId, sw.LayerId, c)) is { State: MoveState.Switched } a && a.RunId == sw.RunId,
                Repoint: async c =>
                {
                    await QueuedTask.Run(() =>
                    {
                        row.Layer.SetDataConnection(oldConn);
                        // The layer's own definition query comes back with its old source.
                        row.Layer.SetDefinitionQuery(sw.DefinitionQuery ?? "");
                    });
                    // A source that does not open is not a switch back: this throws, and the executor points the layer at the copy again.
                    if (!await QueuedTask.Run(() => CatalogViewModel.CanOpen(row.Layer)))
                        throw new InvalidOperationException("The old SDE source could not be opened from this computer.");
                },
                RepointBack: c => QueuedTask.Run(() => { if (current is not null) row.Layer.SetDataConnection(current); }),
                RecordSwitched: c => api.StepAsync(sw.ItemId, sw.LayerId, MoveState.SwitchedBack, MoveState.Switched, sw.RunId, ct: c),
                AskPortalState: async (t, c) =>
                {
                    var a = await api.GetAsync(sw.ItemId, sw.LayerId, c);
                    return a.State == t && a.RunId == sw.RunId ? PortalSwitchState.AtTarget : PortalSwitchState.NotAtTarget;
                },
                LayerPointsAtNewSource: c => QueuedTask.Run(() => !(row.Layer.GetDataConnection() is CIMStandardDataConnection d && d.WorkspaceConnectionString.Contains(sw.ServiceUrl, StringComparison.OrdinalIgnoreCase))),
                ExportChanges: c => Task.FromResult<ExportResult?>(null));

            await SwitchExecutor.RunSwitchBackAsync(plan, edits, null, actions, ct);
            ForgetSwitched(row.Layer.URI);
            GgUi.Tell($"{sw.LayerName} uses its SDE source again", "Only this map changed. Nothing was written to SDE or to the GratisGIS copy, which stays on the portal.", $"The GratisGIS connection was saved at {nowFile}.");
        }
        catch (SwitchRefusedException ex) { GgUi.Tell("Nothing was changed", ex.Message); }
        catch (SwitchFailedException ex) { GgUi.Tell("The switch back did not finish", ex.Message, StandsText(ex.Stands)); }
        catch (Exception ex) { GgUi.Tell("The switch back did not finish", ex.Message.Length > 0 ? ex.Message : "Something went wrong.", "Nothing was changed in SDE."); }
    }

    private static string StandsText(WhereThingsStand s) => s switch
    {
        WhereThingsStand.RestoredToOriginal => "The layer points where it did before.",
        WhereThingsStand.LeftOnNewSource => "The layer points at the other source and the portal does not say so. Switch it by hand in the layer's properties, or run the switch again.",
        WhereThingsStand.PortalUnknown => "The portal did not say whether it recorded the move. The layer was left as it is.",
        _ => "The layer points where it did before.",
    };

    public static async Task SwitchAsync(LayerRow row)
    {
        if (!MoveSwitch.Gate.IsOn) return;
        var client = GratisModule.Current.Session.Client;
        if (client is null) { GgUi.Tell("Sign in first", "Sign in to GratisGIS, then switch the layer."); return; }
        try
        {
            var ct = CancellationToken.None;
            var me = await new UsersApi(client).MeAsync(ct);
            var identity = await LayerExport.SourceIdentityAsync(row.Layer) ?? row.Layer.URI;
            var key = MoveCopy.KeyFor(client, me.Id, identity);
            if (!MoveCopy.LoadVerified().TryGetValue(key, out var verified) || MoveCopy.TargetFor(key) is not { } target)
            { GgUi.Tell("This layer has no verified copy", "Copy it first. The copy is checked against the source, and only a copy that is proven equal can be switched to."); return; }

            var state = await new MoveApi(client).GetAsync(verified.ItemId, verified.LayerId, ct);
            if (state.State != MoveState.Verified || state.RunId != verified.RunId)
            { GgUi.Tell("The portal does not show this copy as verified", "Copy and verify it again, then switch."); return; }

            // The source is read again right before the switch: it must still be what the copy was verified against.
            var recheck = SourceRecheck.NotRun;
            var notCarried = (await ProSourceExporter.ReadFieldDefinitionsAsync(row.Layer)).Where(d => d.Drop).Select(d => d.Name).ToList();
            var source = await ProSourceLayer.CreateAsync(row.Layer, MoveCopy.ExportGrid, row.Choices.DatumStep, notCarried);
            var hasDates = source.Plan.Kinds.Values.Any(k => k is HashKind.DateTime or HashKind.OffsetDateTime);
            var digestNow = await CheckRun.SourceDigestAsync(source, source.Plan.Kinds, source.HasShapes ? MoveCopy.ExportGrid : null, hasDates ? new OffsetWriter(TimeZoneInfo.Utc) : null, ct);
            recheck = string.Equals(digestNow, verified.Digest, StringComparison.Ordinal) ? SourceRecheck.Unchanged : SourceRecheck.Changed;

            var (otherMaps, query) = await QueuedTask.Run(() =>
            {
                var uri = row.Layer.GetDataConnection() is CIMStandardDataConnection c ? c.WorkspaceConnectionString + "|" + c.Dataset : row.Layer.URI;
                var same = 0;
                foreach (var item in Project.Current.GetItems<MapProjectItem>())
                {
                    var map = item.GetMap();
                    if (map is null) continue;
                    foreach (var l in map.GetLayersAsFlattenedList().OfType<FeatureLayer>())
                        if (l.GetDataConnection() is CIMStandardDataConnection lc && lc.WorkspaceConnectionString + "|" + lc.Dataset == uri) same++;
                }
                return (Math.Max(0, same - 1), row.Layer.DefinitionQuery ?? "");
            });

            var numbering = await LayerNumbering.FetchAsync(client, verified.ItemId, verified.Title, ct);
            var number = LayerNumbering.NumberFor(numbering, verified.LayerId);
            if (number is null) { GgUi.Tell("The GratisGIS layer could not be found", "The portal did not list the copied layer, so nothing was changed."); return; }

            // A layer with a definition query: the query is rewritten with the copy's field names and both sides are asked for the rows it shows, twice.
            // Without a query nothing of this runs. Anything that cannot be proven stays a reason in the plan, never a guess.
            Dictionary<string, CopyQueryField>? copyFields = null;
            QueryProof? proof = null;
            if (!string.IsNullOrWhiteSpace(query))
            {
                copyFields = source.Plan.Kinds.ToDictionary(k => k.Key, k => new CopyQueryField(k.Key, k.Value switch
                {
                    HashKind.Int => QueryFieldKind.WholeNumber,
                    HashKind.Double => QueryFieldKind.Number,
                    HashKind.Text => QueryFieldKind.Text,
                    _ => QueryFieldKind.Other,
                }), StringComparer.OrdinalIgnoreCase);
                var t = DefinitionQueryTranslator.Translate(query, copyFields);
                if (t.Ok)
                {
                    try { proof = await QueryProofBuilder.BuildAsync(query.Trim(), t.Where!, await ProQuerySide.CreateAsync(row.Layer), new PortalQuerySide(client, verified.ItemId, verified.Title, number.Value), ct); }
                    catch (OperationCanceledException) { throw; }
                    catch (Exception ex) { GgUi.Tell($"{row.LayerName} cannot be switched yet", "The rows its definition query shows could not be compared with GratisGIS, so nothing was changed.", ex.Message); return; }
                }
            }

            var plan = SwitchPlans.ForSwitch(new SwitchInputs(row.LayerName, state.State, TestDbaConfirmed, recheck, otherMaps, DefinitionQueryRead: true, DefinitionQuery: query, CopyFields: copyFields, QueryProof: proof));
            if (!plan.Allowed) { GgUi.Tell($"{row.LayerName} cannot be switched yet", plan.Blocks.FirstOrDefault() ?? plan.Summary, string.Join("\n", plan.Blocks.Concat(plan.Warnings))); return; }

            var newUrl = FeatureServer.LayerUrl(client.PortalUrl, verified.ItemId, verified.Title, number.Value);
            var serviceUrl = FeatureServer.ServiceUrl(client.PortalUrl, verified.ItemId, verified.Title);

            if (!GgUi.Ask($"Switch {row.LayerName} to GratisGIS?", plan.Summary,
                    string.Join("\n", plan.Steps.Select(s => "• " + s.Text).Concat(plan.Warnings).Append("• The old connection is saved protected, so switching back works only from this Windows account on this PC.")), "Switch", "Not now")) return;

            CIMDataConnection? old = null;
            string? savedText = null;
            var savedFile = Path.Combine(Folder, $"{verified.ItemId}-{verified.LayerId}-{DateTime.UtcNow:yyyyMMddHHmmss}.json");
            var actions = new SwitchActions(
                SaveOldConnection: async c =>
                {
                    old = await QueuedTask.Run(() => row.Layer.GetDataConnection());
                    Directory.CreateDirectory(Folder);
                    savedText = SavedConnection.Build(row.LayerName, row.Layer.URI, old?.ToJson() ?? "", query, DateTimeOffset.UtcNow, Protect);
                    await File.WriteAllTextAsync(savedFile, savedText, c);
                },
                ReadBackOldConnection: async c => old is not null && savedText is not null && string.Equals(await File.ReadAllTextAsync(savedFile, c), savedText, StringComparison.Ordinal) && SavedConnection.Read(savedText, Unprotect) == old.ToJson(),
                PortalStateStillAllows: async c => (await new MoveApi(client).GetAsync(verified.ItemId, verified.LayerId, c)) is { State: MoveState.Verified } a && a.RunId == verified.RunId,
                Repoint: c => QueuedTask.Run(() =>
                {
                    row.Layer.SetDataConnection(new CIMStandardDataConnection
                    {
                        WorkspaceConnectionString = "URL=" + serviceUrl,
                        WorkspaceFactory = WorkspaceFactory.FeatureService,
                        Dataset = number.Value.ToString(),
                        DatasetType = esriDatasetType.esriDTFeatureClass,
                    });
                }),
                RepointBack: c => QueuedTask.Run(() => { if (old is not null) { row.Layer.SetDataConnection(old); row.Layer.SetDefinitionQuery(query ?? ""); } }),
                ApplyDefinitionQuery: (where, c) => QueuedTask.Run(() => row.Layer.SetDefinitionQuery(where)),
                RecordSwitched: c => new MoveApi(client).StepAsync(verified.ItemId, verified.LayerId, MoveState.Switched, MoveState.Verified, verified.RunId, ct: c),
                AskPortalState: async (t, c) =>
                {
                    var a = await new MoveApi(client).GetAsync(verified.ItemId, verified.LayerId, c);
                    return a.State == t && a.RunId == verified.RunId ? PortalSwitchState.AtTarget : PortalSwitchState.NotAtTarget;
                },
                LayerPointsAtNewSource: c => QueuedTask.Run(() => row.Layer.GetDataConnection() is CIMStandardDataConnection d && d.WorkspaceConnectionString.Contains(serviceUrl, StringComparison.OrdinalIgnoreCase)),
                ExportChanges: c => Task.FromResult<ExportResult?>(null));

            await SwitchExecutor.RunSwitchAsync(plan, actions, ct);
            try { SaveSwitched(row.Layer.URI, new SwitchedLayer(verified.ItemId, verified.LayerId, verified.Title, verified.RunId, serviceUrl, number.Value, savedFile, query, row.LayerName)); }
            catch (Exception ex)
            {
                // The layer is switched and the portal says so. Only the note that lets it be switched back from here could not be written.
                GgUi.Tell($"{row.LayerName} now uses the GratisGIS copy", "The switch is done, but the note that lets this add-in switch it back could not be written.",
                    $"The old connection is saved at {savedFile}. {ex.Message}");
                return;
            }
            GgUi.Tell($"{row.LayerName} now uses the GratisGIS copy", "Only this map changed. Your SDE data was not touched.",
                $"The old connection is saved at {savedFile}.\n" + string.Join("\n", SwitchPlans.RetirementChecklist(row.LayerName, hasVersions: false)));
        }
        catch (SwitchRefusedException ex) { GgUi.Tell("Nothing was changed", ex.Message); }
        catch (SwitchFailedException ex) { GgUi.Tell("The switch did not finish", ex.Message, StandsText(ex.Stands)); }
        catch (Exception ex) { GgUi.Tell("The switch did not finish", ex.Message.Length > 0 ? ex.Message : "Something went wrong.", "Nothing was changed in SDE."); }
    }
}
