// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client;

/// <summary>A data layer of a portal map that Pro can draw, in the map's order (first is the top).</summary>
/// <param name="LayerKey">The layer's id inside the dataset, or null when an older map does not say (then the portal's numbering decides, and only when that is certain).</param>
/// <param name="GroupId">The id of the group entry the layer sits in, or null.</param>
public sealed record OpenLayer(string Title, string ItemId, string? LayerKey, bool Visible, double Opacity, string? Group, string? GroupId = null, bool GroupVisible = true);

/// <summary>A layer of the portal map that is not opened, with the reason in plain words.</summary>
public sealed record SkippedLayer(string Title, string Reason);

/// <summary>The camera of the portal map: where it looks and the Pro scale for its zoom.</summary>
public sealed record OpenView(double Longitude, double Latitude, double Scale);

public sealed record MapOpenPlan(string Title, IReadOnlyList<OpenLayer> Layers, IReadOnlyList<SkippedLayer> Skipped, OpenView? View)
{
    /// <summary>What opening does not bring across. Always said, whether or not the map used it: the person cannot see what the portal map had.</summary>
    public const string NotBroughtAcross =
        "Not brought across: symbols and colours, labels, pop-ups, layer filters, scale limits, field marks, drawings and the basemap. Layers draw with Pro's own default look. The portal map keeps all of these, and updating it from Pro keeps them as they are.";

    public string Report()
    {
        var lines = new List<string> { $"Opened \"{Title}\" with {Layers.Count} layer{(Layers.Count == 1 ? "" : "s")}." };
        if (Skipped.Count > 0)
        {
            lines.Add("These layers were not opened:");
            lines.AddRange(Skipped.Select(s => $"  {s.Title}: {s.Reason}"));
        }
        lines.Add(NotBroughtAcross);
        return string.Join("\n", lines);
    }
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
        JsonElement list = default;
        var hasList = data.ValueKind == JsonValueKind.Object && data.TryGetProperty("layers", out list) && list.ValueKind == JsonValueKind.Array;
        if (hasList)
            foreach (var e in list.EnumerateArray())
                if (e.ValueKind == JsonValueKind.Object && Source(e) is { } s && Str(s, "kind") == "group")
                    groups[Str(e, "id") ?? ""] = (Str(e, "title") ?? "Group", !(e.TryGetProperty("visible", out var gv) && gv.ValueKind == JsonValueKind.False));
        if (hasList)
            foreach (var e in list.EnumerateArray())
            {
                if (e.ValueKind != JsonValueKind.Object || Source(e) is not { } src) continue;
                var kind = Str(src, "kind");
                if (kind == "group") continue;
                var name = Str(e, "title") ?? "Layer";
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
                layers.Add(new OpenLayer(name, item, string.IsNullOrEmpty(key) ? null : key, visible, opacity, known ? groups[gid!].Title : null, known ? gid : null, !known || groups[gid!].Visible));
            }
        OpenView? view = null;
        if (data.ValueKind == JsonValueKind.Object && data.TryGetProperty("center", out var c) && c.ValueKind == JsonValueKind.Array && c.GetArrayLength() == 2
            && c[0].ValueKind == JsonValueKind.Number && c[1].ValueKind == JsonValueKind.Number
            && data.TryGetProperty("zoom", out var z) && z.ValueKind == JsonValueKind.Number)
        {
            var lng = c[0].GetDouble(); var lat = c[1].GetDouble();
            view = new OpenView(lng, lat, ScaleForZoom(z.GetDouble(), lat));
        }
        return new MapOpenPlan(title, layers, skipped, view);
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
public sealed record ResolvedLayer(OpenLayer Layer, string Url, string DatasetTitle);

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
            resolved.Add(new ResolvedLayer(l, FeatureServer.LayerUrl(client.PortalUrl, l.ItemId, info.Value.Title, number.Value), info.Value.Title));
        }
        return (resolved, skipped);
    }
}
