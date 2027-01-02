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
/// Switching back is not built here: after the switch the layer is no longer an SDE layer in the pane.
/// </summary>
internal static class ProSwitch
{
    private static string Folder => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "GratisGIS", "ArcGISPro", "switch");

    /// <summary>The test build answers the database administrator's read-only question with this setting. On a real layer it is a question for a person, never a default.</summary>
    private static bool TestDbaConfirmed => Environment.GetEnvironmentVariable("GRATIS_MOVE_TEST_DBA_READONLY") == "1";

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

            var plan = SwitchPlans.ForSwitch(new SwitchInputs(row.LayerName, state.State, TestDbaConfirmed, recheck, otherMaps, DefinitionQueryRead: true, DefinitionQuery: query));
            if (!plan.Allowed) { GgUi.Tell($"{row.LayerName} cannot be switched yet", plan.Blocks.FirstOrDefault() ?? plan.Summary, string.Join("\n", plan.Blocks.Concat(plan.Warnings))); return; }

            var numbering = await LayerNumbering.FetchAsync(client, verified.ItemId, verified.Title, ct);
            var number = LayerNumbering.NumberFor(numbering, verified.LayerId);
            if (number is null) { GgUi.Tell("The GratisGIS layer could not be found", "The portal did not list the copied layer, so nothing was changed."); return; }
            var newUrl = FeatureServer.LayerUrl(client.PortalUrl, verified.ItemId, verified.Title, number.Value);
            var serviceUrl = FeatureServer.ServiceUrl(client.PortalUrl, verified.ItemId, verified.Title);

            if (!GgUi.Ask($"Switch {row.LayerName} to GratisGIS?", plan.Summary,
                    string.Join("\n", plan.Steps.Select(s => "• " + s.Text).Concat(plan.Warnings)), "Switch", "Not now")) return;

            CIMDataConnection? old = null;
            string? savedText = null;
            var savedFile = Path.Combine(Folder, $"{verified.ItemId}-{verified.LayerId}-{DateTime.UtcNow:yyyyMMddHHmmss}.json");
            var actions = new SwitchActions(
                SaveOldConnection: async c =>
                {
                    old = await QueuedTask.Run(() => row.Layer.GetDataConnection());
                    Directory.CreateDirectory(Folder);
                    savedText = JsonSerializer.Serialize(new { layer = row.LayerName, layerUri = row.Layer.URI, connection = old?.ToJson(), definitionQuery = query, savedAt = DateTimeOffset.UtcNow });
                    await File.WriteAllTextAsync(savedFile, savedText, c);
                },
                ReadBackOldConnection: async c => old is not null && savedText is not null && string.Equals(await File.ReadAllTextAsync(savedFile, c), savedText, StringComparison.Ordinal),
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
                RepointBack: c => QueuedTask.Run(() => { if (old is not null) row.Layer.SetDataConnection(old); }),
                RecordSwitched: c => new MoveApi(client).StepAsync(verified.ItemId, verified.LayerId, MoveState.Switched, MoveState.Verified, verified.RunId, ct: c),
                AskPortalState: async (t, c) =>
                {
                    var a = await new MoveApi(client).GetAsync(verified.ItemId, verified.LayerId, c);
                    return a.State == t && a.RunId == verified.RunId ? PortalSwitchState.AtTarget : PortalSwitchState.NotAtTarget;
                },
                LayerPointsAtNewSource: c => QueuedTask.Run(() => row.Layer.GetDataConnection() is CIMStandardDataConnection d && d.WorkspaceConnectionString.Contains(serviceUrl, StringComparison.OrdinalIgnoreCase)),
                ExportChanges: c => Task.FromResult<ExportResult?>(null));

            await SwitchExecutor.RunSwitchAsync(plan, actions, ct);
            GgUi.Tell($"{row.LayerName} now uses the GratisGIS copy", "Only this map changed. Your SDE data was not touched.",
                $"The old connection is saved at {savedFile}.\n" + string.Join("\n", SwitchPlans.RetirementChecklist(row.LayerName, hasVersions: false)));
        }
        catch (SwitchRefusedException ex) { GgUi.Tell("Nothing was changed", ex.Message); }
        catch (SwitchFailedException ex) { GgUi.Tell("The switch did not finish", ex.Message, ex.Stands switch
        {
            WhereThingsStand.RestoredToOriginal => "The layer points where it did before.",
            WhereThingsStand.LeftOnNewSource => "The layer points at the GratisGIS copy and the portal does not say so. Switch it back by hand in the layer's properties, or run the switch again.",
            WhereThingsStand.PortalUnknown => "The portal did not say whether it recorded the switch. The layer was left as it is.",
            _ => "The layer points where it did before.",
        }); }
        catch (Exception ex) { GgUi.Tell("The switch did not finish", ex.Message.Length > 0 ? ex.Message : "Something went wrong.", "Nothing was changed in SDE."); }
    }
}
