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

    private readonly string? _asOf;
    private readonly Func<TimeSpan, CancellationToken, Task> _wait;
    /// <summary>How many times a busy portal (429) is asked again for one call, and the pause before each try.</summary>
    public const int BusyTries = 6;
    public static readonly TimeSpan BusyPause = TimeSpan.FromSeconds(5);

    /// <param name="asOf">The moment the row hashes were read at (<see cref="PortalRowHashes.AsOf"/>). It is sent with every shape read, so a row edited between the two reads is not reported as a shape difference. Null reads the layer as it is now.</param>
    /// <param name="wait">The pause between tries when the portal is busy. Tests pass one that does not wait.</param>
    public PortalShapeReader(PortalClient client, string itemId, string layerId, string? asOf = null, Func<TimeSpan, CancellationToken, Task>? wait = null)
    { _c = client; _itemId = itemId; _layerId = layerId; _asOf = asOf; _wait = wait ?? ((d, ct) => Task.Delay(d, ct)); }

    public ShapeReaderFacts Facts => ShapeGeoJson.PortalFacts;

    public async Task PrepareAsync(IReadOnlyList<string> ids, CancellationToken ct)
    {
        var pending = ids.Select(RowComparison.NormalizeId).Where(i => !_cache.ContainsKey(i)).Distinct(StringComparer.Ordinal).ToList();
        var size = BatchSize;
        var calls = 0;
        var limit = pending.Count * 2 + 10;   // each call settles at least one row, so this is never reached unless the portal misbehaves
        while (pending.Count > 0)
        {
            var batch = pending.Take(size).ToList();
            pending.RemoveRange(0, batch.Count);
            if (++calls > limit)
            {
                foreach (var id in batch.Concat(pending)) _cache[id] = new ShapeRead(null, "GratisGIS did not settle the shape of the row");
                break;
            }
            var query = new List<KeyValuePair<string, string>> { new("ids", string.Join(",", batch)) };
            if (_asOf is not null) query.Add(new("asOf", _asOf));
            JsonElement e = default;
            var done = false;
            var busy = 0;
            while (!done)
            {
                try
                {
                    e = await _c.JsonAsync(HttpMethod.Get, $"/items/{Uri.EscapeDataString(_itemId)}/layers/{Uri.EscapeDataString(_layerId)}/row-shapes", null, query, ct).ConfigureAwait(false);
                    done = true;
                }
                catch (PortalException ex) when (ex.StatusCode == 404)
                {
                    // An older portal has no such route: every row of the batch has no shape, with that reason.
                    foreach (var id in batch) _cache[id] = new ShapeRead(null, "this portal cannot give shapes yet. Update the portal");
                    break;
                }
                catch (PortalException ex) when (ex.StatusCode == 429)
                {
                    // The portal reads only a few shapes at a time and says to come back: wait and ask again, a few times, never for ever.
                    if (++busy >= BusyTries)
                    {
                        // A portal that stayed busy through every try is not asked again for the rest: they are settled the same way at once.
                        foreach (var id in batch.Concat(pending)) _cache[id] = new ShapeRead(null, "GratisGIS was too busy to give the shape, so it was not compared. Try again later");
                        pending.Clear();
                        break;
                    }
                    await _wait(BusyPause, ct).ConfigureAwait(false);
                }
            }
            if (!done) continue;
            var again = Fill(batch, e);
            if (again.Count == 0) continue;
            if (batch.Count == 1)
            {
                // Asked alone and still not sent: it cannot be settled, and "not sent" is never a match.
                _cache[again[0]] = new ShapeRead(null, "GratisGIS could not send the shape of the row");
                continue;
            }
            // The portal's answer was full: ask for the rest again in smaller calls.
            size = Math.Max(1, batch.Count / 2);
            pending.InsertRange(0, again);
        }
    }

    public async Task<ShapeRead> ReadAsync(string id, CancellationToken ct)
    {
        var key = RowComparison.NormalizeId(id);
        if (!_cache.ContainsKey(key)) await PrepareAsync(new[] { key }, ct).ConfigureAwait(false);
        return _cache.TryGetValue(key, out var r) ? r : new ShapeRead(null, "GratisGIS gave no answer for the row");
    }

    /// <returns>The ids the portal left out because its answer was full (<c>notSent</c>), to ask for again.</returns>
    private List<string> Fill(IReadOnlyList<string> batch, JsonElement e)
    {
        var again = new List<string>();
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
            return again;
        }
        var seen = new HashSet<string>(StringComparer.Ordinal);
        if (e.TryGetProperty("shapes", out var shapes) && shapes.ValueKind == JsonValueKind.Array)
        {
            foreach (var s in shapes.EnumerateArray())
            {
                if (s.ValueKind != JsonValueKind.Object || !s.TryGetProperty("id", out var idEl) || idEl.ValueKind != JsonValueKind.String) continue;
                var id = RowComparison.NormalizeId(idEl.GetString() ?? "");
                if (!batch.Contains(id) || !seen.Add(id)) continue;   // a row we did not ask for, or one answered twice: not used
                if (s.TryGetProperty("notSent", out var ns) && ns.ValueKind == JsonValueKind.True) { again.Add(id); continue; }
                _cache[id] = One(s);
            }
        }
        foreach (var id in batch) if (!seen.Contains(id)) _cache[id] = new ShapeRead(null, "GratisGIS gave no answer for the row");
        return again;
    }

    private static ShapeRead One(JsonElement s)
    {
        static bool True(JsonElement o, string name) => !o.TryGetProperty(name, out var v) || v.ValueKind != JsonValueKind.False;   // missing counts as true: unknown blocks
        if (s.TryGetProperty("found", out var f) && f.ValueKind == JsonValueKind.False) return new ShapeRead(null, "the row is not in GratisGIS");
        if (!(f.ValueKind == JsonValueKind.True)) return new ShapeRead(null, "GratisGIS did not say whether it has the row");
        if (s.TryGetProperty("tooLarge", out var tl) && tl.ValueKind == JsonValueKind.True) return new ShapeRead(null, "the shape is too large to compare");
        if (True(s, "hasZ") || True(s, "hasM")) return new ShapeRead(null, "the shape has Z or M values, or GratisGIS did not say it has none; they are not compared");
        if (!s.TryGetProperty("hasShape", out var hs) || hs.ValueKind != JsonValueKind.True) return new ShapeRead(null, "the row has no shape in GratisGIS");
        return s.TryGetProperty("geometry", out var g) ? ShapeGeoJson.Parse(g) : new ShapeRead(null, "GratisGIS gave no shape for the row");
    }
}
