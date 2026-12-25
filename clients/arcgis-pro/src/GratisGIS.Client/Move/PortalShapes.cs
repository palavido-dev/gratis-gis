// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client.Move;

/// <summary>
/// Reads the shapes of rows from the portal's row shapes route, for the portal's side of the shape fallback. Read only. The portal says how its
/// shapes were given: a shape is used only when the answer says it is WGS84, was not simplified and has at least nine decimal places (under a
/// millimetre). Anything else, a row that is not there, a shape with Z or M values, or no shape, is "no shape" with the reason, never a guess.
/// </summary>
public sealed class PortalShapeReader : IShapeReader, IPreparesShapes
{
    public const int BatchSize = 100;
    private const int MinDecimals = 9;
    private readonly PortalClient _c;
    private readonly string _itemId;
    private readonly string _layerId;
    private readonly Dictionary<string, ShapeRead> _cache = new(StringComparer.Ordinal);

    public PortalShapeReader(PortalClient client, string itemId, string layerId) { _c = client; _itemId = itemId; _layerId = layerId; }

    public ShapeReaderFacts Facts => ShapeGeoJson.PortalFacts;

    public async Task PrepareAsync(IReadOnlyList<string> ids, CancellationToken ct)
    {
        var todo = ids.Select(RowComparison.NormalizeId).Where(i => !_cache.ContainsKey(i)).Distinct(StringComparer.Ordinal).ToList();
        for (var at = 0; at < todo.Count; at += BatchSize)
        {
            var batch = todo.Skip(at).Take(BatchSize).ToList();
            JsonElement e;
            try
            {
                e = await _c.JsonAsync(HttpMethod.Get, $"/items/{Uri.EscapeDataString(_itemId)}/layers/{Uri.EscapeDataString(_layerId)}/row-shapes", null,
                    new List<KeyValuePair<string, string>> { new("ids", string.Join(",", batch)) }, ct).ConfigureAwait(false);
            }
            catch (PortalException ex) when (ex.StatusCode == 404)
            {
                // An older portal has no such route: every row of the batch has no shape, with that reason.
                foreach (var id in batch) _cache[id] = new ShapeRead(null, "this portal cannot give shapes yet. Update the portal");
                continue;
            }
            Fill(batch, e);
        }
    }

    public async Task<ShapeRead> ReadAsync(string id, CancellationToken ct)
    {
        var key = RowComparison.NormalizeId(id);
        if (!_cache.ContainsKey(key)) await PrepareAsync(new[] { key }, ct).ConfigureAwait(false);
        return _cache.TryGetValue(key, out var r) ? r : new ShapeRead(null, "GratisGIS gave no answer for the row");
    }

    private void Fill(IReadOnlyList<string> batch, JsonElement e)
    {
        string? bad = null;
        if (!(e.TryGetProperty("coordinateSystem", out var cs) && cs.ValueKind == JsonValueKind.String && string.Equals(cs.GetString(), ShapeGeoJson.PortalFacts.CoordinateSystem, StringComparison.OrdinalIgnoreCase)))
            bad = "GratisGIS did not say its shapes are in the export's coordinate system";
        else if (!(e.TryGetProperty("simplified", out var sm) && sm.ValueKind == JsonValueKind.False))
            bad = "GratisGIS did not say its shapes are not simplified";
        else if (!(e.TryGetProperty("decimals", out var dc) && dc.ValueKind == JsonValueKind.Number && dc.TryGetInt32(out var d) && d >= MinDecimals))
            bad = "GratisGIS gave its shapes rounded to too few decimal places";
        if (bad is not null)
        {
            foreach (var id in batch) _cache[id] = new ShapeRead(null, bad + ", so they cannot be compared");
            return;
        }
        var seen = new HashSet<string>(StringComparer.Ordinal);
        if (e.TryGetProperty("shapes", out var shapes) && shapes.ValueKind == JsonValueKind.Array)
        {
            foreach (var s in shapes.EnumerateArray())
            {
                if (s.ValueKind != JsonValueKind.Object || !s.TryGetProperty("id", out var idEl) || idEl.ValueKind != JsonValueKind.String) continue;
                var id = RowComparison.NormalizeId(idEl.GetString() ?? "");
                if (!batch.Contains(id) || !seen.Add(id)) continue;   // a row we did not ask for, or one answered twice: not used
                _cache[id] = One(s);
            }
        }
        foreach (var id in batch) if (!seen.Contains(id)) _cache[id] = new ShapeRead(null, "GratisGIS gave no answer for the row");
    }

    private static ShapeRead One(JsonElement s)
    {
        static bool True(JsonElement o, string name) => !o.TryGetProperty(name, out var v) || v.ValueKind != JsonValueKind.False;   // missing counts as true: unknown blocks
        if (s.TryGetProperty("found", out var f) && f.ValueKind == JsonValueKind.False) return new ShapeRead(null, "the row is not in GratisGIS");
        if (!(f.ValueKind == JsonValueKind.True)) return new ShapeRead(null, "GratisGIS did not say whether it has the row");
        if (True(s, "hasZ") || True(s, "hasM")) return new ShapeRead(null, "the shape has Z or M values, or GratisGIS did not say it has none; they are not compared");
        if (!s.TryGetProperty("hasShape", out var hs) || hs.ValueKind != JsonValueKind.True) return new ShapeRead(null, "the row has no shape in GratisGIS");
        return s.TryGetProperty("geometry", out var g) ? ShapeGeoJson.Parse(g) : new ShapeRead(null, "GratisGIS gave no shape for the row");
    }
}
