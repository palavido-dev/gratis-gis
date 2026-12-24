// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client;

/// <summary>One sublayer of a portal item as its FeatureServer numbers it.</summary>
/// <param name="Number">The layer number Pro stores for the layer. The portal gives it once and never changes it.</param>
/// <param name="Name">The layer's name on the FeatureServer.</param>
/// <param name="LayerId">The layer's id inside the item (data.layers[n].id). Null when the portal does not say.</param>
public sealed record ServiceLayer(int Number, string Name, string? LayerId);

/// <summary>
/// The portal's own layer numbering. A layer's number is NOT its position in the item's list: it is given
/// the first time the layer is seen and kept for good, so after a layer is removed or the list is reordered
/// the two differ. Every lookup between a Pro layer number and an item layer id goes through here, and an
/// answer that cannot be found is null, never the first layer or the same position.
/// </summary>
public static class LayerNumbering
{
    /// <summary>Reads the answer of <c>.../FeatureServer/layers?f=json</c>: layers and tables, each with its number.</summary>
    public static IReadOnlyList<ServiceLayer> Parse(JsonElement doc)
    {
        var found = new List<ServiceLayer>();
        foreach (var key in new[] { "layers", "tables" })
        {
            if (!doc.TryGetProperty(key, out var arr) || arr.ValueKind != JsonValueKind.Array) continue;
            foreach (var l in arr.EnumerateArray())
            {
                if (!l.TryGetProperty("id", out var n) || !n.TryGetInt32(out var number)) continue;
                var name = l.TryGetProperty("name", out var nm) && nm.ValueKind == JsonValueKind.String ? nm.GetString() ?? "" : "";
                var id = l.TryGetProperty("gratisLayerId", out var g) && g.ValueKind == JsonValueKind.String && g.GetString() is { Length: > 0 } s ? s : null;
                found.Add(new ServiceLayer(number, name, id));
            }
        }
        return found.OrderBy(l => l.Number).ToList();
    }

    /// <summary>The item layer id behind a Pro layer number, or null when the number is not in the list or the portal did not name the layer.</summary>
    public static string? LayerIdFor(IReadOnlyList<ServiceLayer> layers, int number) =>
        layers.FirstOrDefault(l => l.Number == number)?.LayerId;

    /// <summary>The number Pro uses for an item layer id, or null.</summary>
    public static int? NumberFor(IReadOnlyList<ServiceLayer> layers, string layerId) =>
        layers.FirstOrDefault(l => string.Equals(l.LayerId, layerId, StringComparison.Ordinal))?.Number;

    /// <summary>The id of the item's only layer, or null when it has none or more than one. For an item known to hold a single layer.</summary>
    public static string? OnlyLayerId(IReadOnlyList<ServiceLayer> layers) =>
        layers.Count == 1 ? layers[0].LayerId : null;

    /// <summary>Asks the portal for the numbering of one data layer item.</summary>
    public static async Task<IReadOnlyList<ServiceLayer>> FetchAsync(PortalClient client, string itemId, string title, CancellationToken ct = default)
    {
        var doc = await client.JsonAsync(HttpMethod.Get,
            $"/geoservices/rest/services/{FeatureServer.ServiceName(itemId, title)}/FeatureServer/layers", null,
            new[] { new KeyValuePair<string, string>("f", "json") }, ct).ConfigureAwait(false);
        if (doc.ValueKind == JsonValueKind.Object && doc.TryGetProperty("error", out var err))
            throw new PortalException("The portal would not list the layers of this item" +
                (err.ValueKind == JsonValueKind.Object && err.TryGetProperty("message", out var m) && m.GetString() is { Length: > 0 } msg ? $": {msg}" : "."));
        return Parse(doc);
    }

    /// <summary>What to tell the person when a layer cannot be named. Used by every caller so the wording is the same.</summary>
    public static string NotFoundMessage(string layerName) =>
        $"GratisGIS cannot tell which layer \"{layerName}\" is any more. It may have been removed, or this portal is too old to say. Nothing was changed.";
}
