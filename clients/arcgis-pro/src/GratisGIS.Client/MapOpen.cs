// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client;

/// <summary>A data layer of a portal map that Pro can draw, in the map's order (first is the top).</summary>
/// <param name="LayerKey">The layer's id inside the dataset, or null when an older map does not say (then the portal's numbering decides, and only when that is certain).</param>
/// <param name="GroupId">The id of the group entry the layer sits in, or null.</param>
public sealed record OpenLayer(string Title, string ItemId, string? LayerKey, bool Visible, double Opacity, string? Group, string? GroupId = null, bool GroupVisible = true, LayerLook? Look = null, LayerColors? Colors = null);

/// <summary>A group of the portal map. <paramref name="ParentId"/> is the group that holds it, or null at the top.</summary>
public sealed record OpenGroup(string Id, string Title, bool Visible, string? ParentId);

/// <summary>A layer of the portal map that is not opened, with the reason in plain words.</summary>
public sealed record SkippedLayer(string Title, string Reason);

/// <summary>The camera of the portal map: where it looks and the Pro scale for its zoom.</summary>
public sealed record OpenView(double Longitude, double Latitude, double Scale);

public sealed record MapOpenPlan(string Title, IReadOnlyList<OpenLayer> Layers, IReadOnlyList<SkippedLayer> Skipped, OpenView? View, IReadOnlyList<string>? LostList = null, IReadOnlyList<SkippedLayer>? NotAppliedList = null, IReadOnlyList<OpenGroup>? GroupList = null)
{
    /// <summary>Every group of the portal map, so a group inside a group opens inside it.</summary>
    public IReadOnlyList<OpenGroup> Groups => GroupList ?? Array.Empty<OpenGroup>();

    /// <summary>Things on a layer that could not be copied to Pro (a filter whose test Pro cannot say). Each is named with its reason, never dropped silently.</summary>
    public IReadOnlyList<SkippedLayer> NotApplied => NotAppliedList ?? Array.Empty<SkippedLayer>();

    /// <summary>What this map really had that Pro does not show. Only things the portal map uses are listed, so a map without labels never mentions labels.</summary>
    public IReadOnlyList<string> Lost => LostList ?? Array.Empty<string>();

    /// <summary>One plain line, for Pro's notification when everything opened.</summary>
    public string Headline() => $"Opened \"{Title}\" with {Layers.Count} layer{(Layers.Count == 1 ? "" : "s")}";

    /// <summary>The notification title.</summary>
    public string NoticeTitle() => $"Opened \"{Title}\"";

    /// <summary>The notification text: the layer count, and one short note naming only what this map had that stays in the portal.</summary>
    public string Notice()
    {
        var count = $"{Layers.Count} layer{(Layers.Count == 1 ? "" : "s")}.";
        if (Lost.Count == 0) return count;
        var named = Lost.Count <= 3 ? JoinWords(Lost) : string.Join(", ", Lost.Take(3)) + " and more";
        return $"{count} {Capitalize(named)} {(Lost.Count == 1 && Lost[0] == "the basemap" ? "stays" : "stay")} in the portal.";
    }

    /// <summary>Only when a layer could not be opened is a window needed.</summary>
    public bool NeedsWindow => Skipped.Count > 0 || NotApplied.Count > 0;

    public string Report()
    {
        var lines = new List<string> { Headline() + "." };
        if (Skipped.Count > 0)
        {
            lines.Add("These layers were not opened:");
            lines.AddRange(Skipped.Select(s => $"  {s.Title}: {s.Reason}"));
        }
        if (NotApplied.Count > 0)
        {
            lines.Add("These could not be copied, so the layer shows everything it has:");
            lines.AddRange(NotApplied.Select(s => $"  {s.Title}: {s.Reason}"));
        }
        lines.Add("Came across: the layer order and groups, what is on or off, transparency, filters, zoom limits, colors and the starting view.");
        lines.Add("Colors are close to the portal's, not identical.");
        if (Lost.Count > 0) lines.Add("Not shown in Pro: " + JoinWords(Lost) + ".");
        lines.Add("The portal map keeps everything.");
        return string.Join("\n", lines);
    }

    private static string Capitalize(string t) => t.Length == 0 ? t : char.ToUpperInvariant(t[0]) + t.Substring(1);

    private static string JoinWords(IReadOnlyList<string> w) => w.Count switch { 0 => "", 1 => w[0], _ => string.Join(", ", w.Take(w.Count - 1)) + " and " + w[^1] };
}

/// <summary>
/// Turns a portal map document into the layers Pro can open. Pure: the portal is asked afterwards, in <see cref="MapOpenResolver"/>.
/// The document lists layers top first. Groups are sibling entries with a group source, and members name their group.
/// </summary>
public static class MapOpen
{
    public static MapOpenPlan Plan(string title, JsonElement data)
    {
        var layers = new List<OpenLayer>();
        var skipped = new List<SkippedLayer>();
        var groups = new Dictionary<string, (string Title, bool Visible)>();
        var groupEntries = new Dictionary<string, JsonElement>();
        JsonElement list = default;
        var hasList = data.ValueKind == JsonValueKind.Object && data.TryGetProperty("layers", out list) && list.ValueKind == JsonValueKind.Array;
        if (hasList)
            foreach (var e in list.EnumerateArray())
                if (e.ValueKind == JsonValueKind.Object && Source(e) is { } s && Str(s, "kind") == "group")
                {
                    groups[Str(e, "id") ?? ""] = (Str(e, "title") ?? "Group", !(e.TryGetProperty("visible", out var gv) && gv.ValueKind == JsonValueKind.False));
                    groupEntries[Str(e, "id") ?? ""] = e;
                }
        if (hasList)
            foreach (var e in list.EnumerateArray())
            {
                if (e.ValueKind != JsonValueKind.Object) continue;
                var name = Str(e, "title") ?? "Layer";
                // A layer with no source is still a layer of the map: it is named as not opened, never dropped without a word.
                if (Source(e) is not { } src) { skipped.Add(new SkippedLayer(name, "The map does not say where this layer comes from.")); continue; }
                var kind = Str(src, "kind");
                if (kind == "group") continue;
                if (kind != "data-layer")
                {
                    skipped.Add(new SkippedLayer(name, kind switch
                    {
                        "tile" => "Image layers are not opened in Pro yet.",
                        "arcgis-rest" => "Map service layers are not opened in Pro yet.",
                        "geojson-url" or "geojson-inline" => "GeoJSON layers are not opened in Pro yet.",
                        "postgis-live" => "Live database layers are not opened in Pro.",
                        "point-cloud" => "Point cloud layers are not opened in Pro yet.",
                        _ => "This kind of layer is not opened in Pro.",
                    }));
                    continue;
                }
                var item = Str(src, "itemId");
                var key = Str(src, "layerKey");
                if (item is null) { skipped.Add(new SkippedLayer(name, "The map does not say which dataset this layer is from.")); continue; }
                var opacity = e.TryGetProperty("opacity", out var o) && o.ValueKind == JsonValueKind.Number ? Math.Clamp(o.GetDouble(), 0, 1) : 1.0;
                var visible = !(e.TryGetProperty("visible", out var v) && v.ValueKind == JsonValueKind.False);
                var gid = Str(e, "groupId");
                var known = gid is not null && groups.TryGetValue(gid, out var gt);
                layers.Add(new OpenLayer(name, item, string.IsNullOrEmpty(key) ? null : key, visible, opacity, known ? groups[gid!].Title : null, known ? gid : null, !known || groups[gid!].Visible, LayerLook.Read(e, GroupChain(e, groupEntries)), LayerColors.Read(e)));
            }
        OpenView? view = null;
        if (data.ValueKind == JsonValueKind.Object && data.TryGetProperty("center", out var c) && c.ValueKind == JsonValueKind.Array && c.GetArrayLength() == 2
            && c[0].ValueKind == JsonValueKind.Number && c[1].ValueKind == JsonValueKind.Number
            && data.TryGetProperty("zoom", out var z) && z.ValueKind == JsonValueKind.Number)
        {
            var lng = c[0].GetDouble(); var lat = c[1].GetDouble();
            view = new OpenView(lng, lat, ScaleForZoom(z.GetDouble(), lat));
        }
        var groupList = groupEntries.Select(g =>
        {
            var parent = Str(g.Value, "groupId");
            return new OpenGroup(g.Key, groups[g.Key].Title, groups[g.Key].Visible, parent is not null && parent != g.Key && groups.ContainsKey(parent) ? parent : null);
        }).ToList();
        return new MapOpenPlan(title, layers, skipped, view, LostFor(data), null, groupList);
    }

    /// <summary>The groups a layer sits in, its own group first and then the group that holds that one. Stops on a cycle or an unknown group.</summary>
    private static IReadOnlyList<JsonElement> GroupChain(JsonElement entry, Dictionary<string, JsonElement> groups)
    {
        var chain = new List<JsonElement>();
        var seen = new HashSet<string>();
        var id = Str(entry, "groupId");
        while (id is not null && seen.Add(id) && groups.TryGetValue(id, out var g))
        {
            chain.Add(g);
            id = Str(g, "groupId");
        }
        return chain;
    }

    /// <summary>
    /// What the map has that opening does not bring across. Each look-alike the add-in learns to translate comes off this list, so the
    /// notice never names a thing that did come across. Only data layers that open are looked at.
    /// </summary>
    internal static IReadOnlyList<string> LostFor(JsonElement data)
    {
        var lost = new List<string>();
        if (data.ValueKind != JsonValueKind.Object) return lost;
        bool labels = false, popups = false, marks = false, icons = false, extrusion = false, dashes = false, zoomSymbols = false;
        if (data.TryGetProperty("layers", out var list) && list.ValueKind == JsonValueKind.Array)
            foreach (var e in list.EnumerateArray())
            {
                if (e.ValueKind != JsonValueKind.Object || Source(e) is not { } src || Str(src, "kind") != "data-layer") continue;
                // The geometry is optional in the map. When it is not said, the claim is made anyway: a setting the map has is named.
                var geometry = Str(e, "legendGeometry");
                bool Is(string g) => geometry is null || geometry == g;
                if (e.TryGetProperty("style", out var stl) && stl.ValueKind == JsonValueKind.Object)
                {
                    if (Is("point") && stl.TryGetProperty("point", out var sp) && Str(sp, "symbol") == "icon") icons = true;
                    if (Is("polygon") && stl.TryGetProperty("polygon", out var sg))
                    {
                        if (sg.TryGetProperty("extrusion", out var ex) && ex.ValueKind == JsonValueKind.Object && ex.TryGetProperty("enabled", out var exe) && exe.ValueKind == JsonValueKind.True) extrusion = true;
                        if (Str(sg, "strokeDashStyle") is { } pd && pd != "solid") dashes = true;
                    }
                    if (Is("line") && stl.TryGetProperty("line", out var sl) && Str(sl, "dashStyle") is { } ds && ds != "solid") dashes = true;
                }
                if (e.TryGetProperty("scaledSymbology", out var ss) && ss.ValueKind == JsonValueKind.Array && ss.GetArrayLength() > 0) zoomSymbols = true;
                if (e.TryGetProperty("renderer", out var rr) && rr.ValueKind == JsonValueKind.Object && rr.TryGetProperty("categories", out var rc) && rc.ValueKind == JsonValueKind.Array
                    && rc.EnumerateArray().Any(c => c.ValueKind == JsonValueKind.Object && !string.IsNullOrEmpty(Str(c, "iconName")))) icons = true;
                if (e.TryGetProperty("labels", out var l) && l.ValueKind == JsonValueKind.Object && l.TryGetProperty("enabled", out var le) && le.ValueKind == JsonValueKind.True) labels = true;
                if (e.TryGetProperty("popup", out var p) && p.ValueKind == JsonValueKind.Object)
                {
                    var custom = (p.TryGetProperty("fields", out var pf) && pf.ValueKind == JsonValueKind.Array && pf.GetArrayLength() > 0)
                        || !string.IsNullOrEmpty(Str(p, "titleTemplate")) || !string.IsNullOrEmpty(Str(p, "bodyTemplate"))
                        || (Str(p, "mode") is { } m && m != "all")
                        || (p.TryGetProperty("enabled", out var pe) && pe.ValueKind == JsonValueKind.False);
                    if (custom) popups = true;
                }
                if (e.TryGetProperty("interactions", out var ia) && ia.ValueKind == JsonValueKind.Object && ia.TryGetProperty("editingEnabled", out var ee) && ee.ValueKind == JsonValueKind.True) marks = true;
            }
        if (icons) lost.Add("icons");
        if (dashes) lost.Add("dashed lines");
        if (zoomSymbols) lost.Add("symbols that change with zoom");
        if (extrusion) lost.Add("3D extrusion");
        if (labels) lost.Add("labels");
        if (popups) lost.Add("pop-ups");
        if (marks) lost.Add("field marks");
        if (data.TryGetProperty("drawings", out var d) && d.ValueKind == JsonValueKind.Array && d.GetArrayLength() > 0) lost.Add("drawings");
        // Pro's map is opened with no basemap. The portal's basemap (a tile map, imagery) stays in the portal, and the map only holds its id, not a name.
        if (data.TryGetProperty("basemap", out var bm) && bm.ValueKind == JsonValueKind.String) lost.Add("the basemap");
        return lost;
    }

    private static JsonElement? Source(JsonElement e) => e.TryGetProperty("source", out var s) && s.ValueKind == JsonValueKind.Object ? s : null;
    private static string? Str(JsonElement e, string n) => e.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    /// <summary>The inverse of <see cref="GratisGIS.Client.Publish.MapBuilder.ZoomForScale"/>: the Pro scale for a portal zoom at a latitude.</summary>
    public static double ScaleForZoom(double zoom, double latitudeDeg)
    {
        const double earthCircumference = 40075016.686;
        const double metersPerCssPixel = 0.0254 / 96;
        var lat = Math.Clamp(latitudeDeg, -85.051129, 85.051129);
        var z = Math.Clamp(zoom, 0, 22);
        return earthCircumference * Math.Cos(lat * Math.PI / 180) / (512 * Math.Pow(2, z) * metersPerCssPixel);
    }
}

/// <summary>A layer ready to add: the address Pro opens, found through the portal's own layer numbering.</summary>
public sealed record ResolvedLayer(OpenLayer Layer, string Url, string DatasetTitle, string? Access = null);

/// <summary>What to tell the person when Pro could not add a layer of an opened map, in the layer's own terms.</summary>
public static class OpenFailure
{
    /// <summary>True when the layer is shared with everyone, so Pro needs no sign-in for it.</summary>
    public static bool IsPublic(string? access) => string.Equals(access, "public", StringComparison.OrdinalIgnoreCase);

    /// <summary>True when Pro would have asked for a sign-in: the portal says the layer is not shared with everyone.</summary>
    public static bool NeedsKey(string? access) => !string.IsNullOrWhiteSpace(access) && !IsPublic(access);

    /// <summary>One sentence of why and what to do, not Pro's own message.</summary>
    public static string Reason(string? access, string? username, string? proMessage)
    {
        var who = string.IsNullOrWhiteSpace(username) ? "your user name" : $"your user name ({username.Trim()})";
        if (NeedsKey(access))
            return $"It is not shared with everyone, so Pro needs {who} and a personal API key as the password. Add an API key, then open the map again and fill in Pro's sign-in box.";
        if (IsPublic(access))
            return "Pro could not open it, although it is shared with everyone. Pro keeps a failed sign-in until it restarts, so if it was private a moment ago, restart Pro and open the map again.";
        return CatalogHints.ExplainAddFailure(proMessage, username) ?? "Pro could not open it, most likely because the sign-in box was canceled or refused.";
    }
}

/// <summary>Finds the FeatureServer address of each layer. A layer that cannot be found is skipped with its reason, never guessed.</summary>
public static class MapOpenResolver
{
    public static async Task<(IReadOnlyList<ResolvedLayer> Layers, IReadOnlyList<SkippedLayer> Skipped)> ResolveAsync(
        PortalClient client, MapOpenPlan plan, CancellationToken ct = default)
    {
        var resolved = new List<ResolvedLayer>();
        var skipped = new List<SkippedLayer>();
        var byItem = new Dictionary<string, (string Title, IReadOnlyList<ServiceLayer> Numbering, JsonElement Item)?>(StringComparer.OrdinalIgnoreCase);
        foreach (var l in plan.Layers)
        {
            if (!byItem.TryGetValue(l.ItemId, out var info))
            {
                try
                {
                    var item = await client.JsonAsync(HttpMethod.Get, $"/items/{Uri.EscapeDataString(l.ItemId)}", null, null, ct).ConfigureAwait(false);
                    var t = item.ValueKind == JsonValueKind.Object && item.TryGetProperty("title", out var tt) && tt.ValueKind == JsonValueKind.String ? tt.GetString()! : "";
                    info = (t, await LayerNumbering.FetchAsync(client, l.ItemId, t, ct).ConfigureAwait(false), item);
                }
                catch (PortalException) { info = null; }
                byItem[l.ItemId] = info;
            }
            if (info is null) { skipped.Add(new SkippedLayer(l.Title, "The dataset is not reachable. It may have been deleted, or your account may not have access to it.")); continue; }
            // A map that names no layer is resolved only when the portal's numbering leaves exactly one possibility.
            var key = l.LayerKey ?? LayerNumbering.Resolve(info.Value.Numbering, null, info.Value.Item);
            var number = key is null ? (int?)null : LayerNumbering.NumberFor(info.Value.Numbering, key);
            if (number is null) { skipped.Add(new SkippedLayer(l.Title, "The portal did not give this layer a number, so it is not guessed.")); continue; }
            var itemAccess = info.Value.Item.ValueKind == JsonValueKind.Object && info.Value.Item.TryGetProperty("access", out var acc) && acc.ValueKind == JsonValueKind.String ? acc.GetString() : null;
            resolved.Add(new ResolvedLayer(l, FeatureServer.LayerUrl(client.PortalUrl, l.ItemId, info.Value.Title, number.Value), info.Value.Title, itemAccess));
        }
        return (resolved, skipped);
    }
}
