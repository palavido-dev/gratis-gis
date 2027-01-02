// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: compiled only by the Windows build.
using ArcGIS.Core.CIM;
using ArcGIS.Desktop.Core;
using ArcGIS.Desktop.Framework;
using ArcGIS.Desktop.Framework.Threading.Tasks;
using ArcGIS.Desktop.Mapping;
using ArcGIS.Core.Geometry;
using GratisGIS.Client;
using ProMessageBox = ArcGIS.Desktop.Framework.Dialogs.MessageBox;

namespace GratisGIS.ProAddIn;

/// <summary>
/// Opens a portal map as a new map in Pro: its data layers in the portal's order and groups, visibility and opacity, and the camera.
/// Styling is not read back from the portal, and the window says so. The map on the portal is only read.
/// </summary>
internal static class OpenMapInPro
{
    /// <summary>The fields of the opened layer as Pro sees them. If they cannot be read the list is empty, and no field then counts as found.</summary>
    private static IReadOnlyList<LayerField> FieldsOf(FeatureLayer layer)
    {
        try
        {
            using var fc = layer.GetFeatureClass();
            using var def = fc.GetDefinition();
            return def.GetFields().Select(f => new LayerField(f.Name, f.AliasName,
                f.FieldType is ArcGIS.Core.Data.FieldType.Integer or ArcGIS.Core.Data.FieldType.SmallInteger or ArcGIS.Core.Data.FieldType.BigInteger
                    or ArcGIS.Core.Data.FieldType.Double or ArcGIS.Core.Data.FieldType.Single ? FilterFieldKind.Number
                : f.FieldType == ArcGIS.Core.Data.FieldType.String ? FilterFieldKind.Text
                : FilterFieldKind.Other)).ToList();
        }
        catch (Exception) { return Array.Empty<LayerField>(); }
    }

    public static async Task RunAsync(PortalSession session, ItemSummary item, Action<string> status, CancellationToken ct)
    {
        var client = session.Client ?? throw new PortalException("You are not signed in.");
        status($"Reading {item.Title}...");
        var stored = await new MapUpdateApi(client).ReadAsync(item.Id, ct);
        var plan = MapOpen.Plan(stored.Title, stored.Data);
        status("Finding the layers...");
        var (resolved, unresolved) = await MapOpenResolver.ResolveAsync(client, plan, ct);
        var skipped = plan.Skipped.Concat(unresolved).ToList();
        if (resolved.Count == 0)
            throw new PortalException("None of this map's layers could be opened in Pro.\n" + string.Join("\n", skipped.Select(s => $"{s.Title}: {s.Reason}")));

        status("Opening the map...");
        var map = await QueuedTask.Run(() => MapFactory.Instance.CreateMap(stored.Title, MapType.Map, MapViewingMode.Map, Basemap.None));
        var pane = await FrameworkApplication.Panes.CreateMapPaneAsync(map);
        var failed = new List<SkippedLayer>();
        var failedKeys = new List<OpenLayer>();
        var notApplied = new List<SkippedLayer>();
        var latitude = plan.View?.Latitude;
        var user = session.Username;
        var needKey = false;
        await QueuedTask.Run(() =>
        {
            // Layers are added at the top, so the bottom one goes first and the portal's top layer ends up on top.
            var groups = new Dictionary<string, GroupLayer>(StringComparer.Ordinal);
            var making = new HashSet<string>(StringComparer.Ordinal);
            var madeGroups = new List<GroupLayer>();
            // A group is made when its first layer needs it, inside the group that holds it (and so on up), at the top of its container.
            GroupLayer GroupFor(string groupId, string? fallbackTitle, bool fallbackVisible)
            {
                if (groups.TryGetValue(groupId, out var made)) return made;
                var info = plan.Groups.FirstOrDefault(g => g.Id == groupId);
                ILayerContainerEdit parent = map;
                if (info?.ParentId is { Length: > 0 } pid && making.Add(groupId))
                {
                    parent = GroupFor(pid, null, true);
                    making.Remove(groupId);
                    // A cycle can make this group while its parent was being made. One group per id.
                    if (groups.TryGetValue(groupId, out var again)) return again;
                }
                var created = LayerFactory.Instance.CreateGroupLayer(parent, 0, info?.Title ?? fallbackTitle ?? "Group");
                if (!(info?.Visible ?? fallbackVisible)) created.SetVisibility(false);
                madeGroups.Add(created);
                return groups[groupId] = created;
            }
            foreach (var r in Enumerable.Reverse(resolved))
            {
                ct.ThrowIfCancellationRequested();
                ILayerContainerEdit container = map;
                GroupLayer? target = null;
                if (r.Layer.GroupId is { Length: > 0 } gid)
                {
                    target = GroupFor(gid, r.Layer.Group, r.Layer.GroupVisible);
                    container = target;
                }
                // A plain address: no token in the project file. Pro asks for a sign-in the first time.
                FeatureLayer? made;
                string? proMessage = null;
                try
                {
                    made = LayerFactory.Instance.CreateLayer<FeatureLayer>(
                        new FeatureLayerCreationParams(new Uri(r.Url)) { Name = r.Layer.Title, IsVisible = r.Layer.Visible }, container);
                }
                catch (Exception ex) { made = null; proMessage = ex.Message; }
                // A canceled or refused sign-in box makes Pro throw, or hand back nothing. One layer that cannot be added never stops the others.
                if (made is null)
                {
                    failedKeys.Add(r.Layer); failed.Add(new SkippedLayer(r.Layer.Title, OpenFailure.Reason(r.Access, user, proMessage)));
                    if (OpenFailure.NeedsKey(r.Access)) needKey = true;
                    continue;
                }
                // Pro may put a new layer at the top of the map even when a group was named. Moving it is cheap and makes the group hold it.
                if (target is not null && !string.Equals((made.Parent as ArcGIS.Desktop.Mapping.Layer)?.URI, target.URI, StringComparison.Ordinal))
                {
                    try { map.MoveLayer(made, target, 0); } catch (Exception) { /* left where Pro put it; the layer is still there */ }
                }
                if (!CatalogViewModel.CanOpen(made))
                {
                    try { (made.Parent as ILayerContainerEdit ?? map).RemoveLayer(made); } catch (Exception) { /* already gone */ }
                    failedKeys.Add(r.Layer); failed.Add(new SkippedLayer(r.Layer.Title, OpenFailure.Reason(r.Access, user, null)));
                    if (OpenFailure.NeedsKey(r.Access)) needKey = true;
                    continue;
                }
                if (r.Layer.Opacity < 1) made.SetTransparency((1 - r.Layer.Opacity) * 100);
                // The portal's filter and zoom limits. What cannot be said exactly is left off and named in the result.
                var fields = r.Layer.Look is not null || r.Layer.Colors is not null ? FieldsOf(made) : Array.Empty<LayerField>();
                if (r.Layer.Colors is { } colors)
                {
                    var plan2 = ColorsToApply.For(colors, fields);
                    try { OpenMapColors.Apply(made, colors, plan2); }
                    catch (Exception ex) { notApplied.Add(new SkippedLayer(r.Layer.Title, "colors not copied: " + ex.Message)); }
                    foreach (var problem in plan2.Problems) notApplied.Add(new SkippedLayer(r.Layer.Title, problem));
                }
                if (r.Layer.Look is { } look)
                {
                    var apply = LookToApply.For(look, fields, latitude);
                    if (apply.Where is not null) made.SetDefinitionQuery(apply.Where);
                    if (apply.MinScale > 0) made.SetMinScale(apply.MinScale);
                    if (apply.MaxScale > 0) made.SetMaxScale(apply.MaxScale);
                    foreach (var problem in apply.Problems) notApplied.Add(new SkippedLayer(r.Layer.Title, problem));
                }
            }
            // A group whose layers all failed would be left empty. Inner groups first.
            for (var gi = madeGroups.Count - 1; gi >= 0; gi--)
            {
                try { if (!madeGroups[gi].Layers.Any()) (madeGroups[gi].Parent as ILayerContainerEdit ?? map).RemoveLayer(madeGroups[gi]); }
                catch (Exception) { /* left as it is */ }
            }
        });
        var portalAddress = session.PortalUrl;
        (string Text, string Url)? keyLink = needKey && portalAddress is not null ? ("Add an API key", portalAddress.TrimEnd('/') + "/settings/api-keys") : null;
        if (failed.Count == resolved.Count)
        {
            // Nothing opened: leave no empty map in the project, and say for each layer why.
            var removed = false;
            try
            {
                removed = await QueuedTask.Run(() =>
                {
                    var mapItem = Project.Current.GetItems<MapProjectItem>().FirstOrDefault(mi => string.Equals(mi.GetMap()?.URI, map.URI, StringComparison.Ordinal));
                    return mapItem is not null && Project.Current.RemoveItem(mapItem);
                });
            }
            catch (Exception) { /* reported below */ }
            var none = new MapOpenPlan(plan.Title, Array.Empty<OpenLayer>(), skipped.Concat(failed).ToList(), plan.View, plan.Lost);
            GgUi.Tell($"Could not open \"{plan.Title}\"", "None of its layers could be opened." + (removed ? " No empty map was kept." : " An empty map of that name was left in the project."),
                none.Report(), Tone.Warn, string.Join("; ", none.Skipped.Take(3).Select(x => $"{x.Title}: {x.Reason}")), keyLink?.Text, keyLink?.Url);
            return;
        }
        var view = pane?.MapView ?? MapView.Active;
        if (plan.View is { } v && view is not null)
        {
            var cam = await QueuedTask.Run(() =>
            {
                if (view.Map.SpatialReference is not { } sr) return null;
                if (GeometryEngine.Instance.Project(MapPointBuilderEx.CreateMapPoint(v.Longitude, v.Latitude, SpatialReferences.WGS84), sr) is not MapPoint pt) return null;
                var c = view.Camera;
                c.X = pt.X; c.Y = pt.Y; c.Scale = v.Scale;
                return c;
            });
            if (cam is not null) await view.ZoomToAsync(cam, TimeSpan.Zero);
        }
        var all = new MapOpenPlan(plan.Title, plan.Layers.Where(l => !failedKeys.Contains(l)).ToList(), skipped.Concat(failed).ToList(), plan.View, plan.Lost, notApplied);
        // Nothing to decide when it all opened: Pro's own notification says so. A window only when a layer did not open.
        if (all.NeedsWindow)
        {
            var line = new List<string>();
            if (all.Skipped.Count > 0) line.Add($"Not opened: {string.Join(", ", all.Skipped.Take(3).Select(x => x.Title))}{(all.Skipped.Count > 3 ? $" and {all.Skipped.Count - 3} more" : "")}.");
            if (all.NotApplied.Count > 0) line.Add($"{all.NotApplied.Count} thing{(all.NotApplied.Count == 1 ? "" : "s")} could not be copied.");
            GgUi.Tell(all.Headline(), string.Join(" ", line), all.Report(), Tone.Warn, string.Join("; ", all.Skipped.Concat(all.NotApplied).Take(3).Select(x => $"{x.Title}: {x.Reason}")), keyLink?.Text, keyLink?.Url);
        }
        else GgUi.Notify(all.NoticeTitle(), all.Notice());
    }
}
