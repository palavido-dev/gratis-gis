// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client.Move;

/// <summary>
/// The GratisGIS side of the definition query proof: the ids of the rows the portal's own FeatureServer shows for a where clause, the way Pro would ask for them
/// once the layer is switched. It only reads. It pages to the end and throws on an error, a missing id field or a page limit, so a cut answer is never given as whole.
/// </summary>
public sealed class PortalQuerySide : IQueryRowSide
{
    public const int PageSize = 2000;
    public const int MaxPages = 100_000;
    private readonly PortalClient _client;
    private readonly string _path;

    public PortalQuerySide(PortalClient client, string itemId, string title, int layerNumber)
    {
        _client = client;
        _path = $"/geoservices/rest/services/{FeatureServer.ServiceName(itemId, title)}/FeatureServer/{layerNumber}/query";
    }

    private static string Clause(string where) => string.IsNullOrWhiteSpace(where) ? "1=1" : where.Trim();

    private static void ThrowIfError(JsonElement doc)
    {
        if (doc.ValueKind == JsonValueKind.Object && doc.TryGetProperty("error", out var err))
            throw new PortalException("GratisGIS could not run the query" +
                (err.ValueKind == JsonValueKind.Object && err.TryGetProperty("message", out var m) && m.GetString() is { Length: > 0 } msg ? $": {msg}" : "."));
    }

    public async Task<IReadOnlyCollection<string>> IdsShownAsync(string where, CancellationToken ct)
    {
        var ids = new List<string>();
        for (var page = 0; ; page++)
        {
            if (page >= MaxPages) throw new PortalException("The answer of GratisGIS had too many pages. It was stopped.");
            ct.ThrowIfCancellationRequested();
            var doc = await _client.JsonAsync(HttpMethod.Get, _path, null, new[]
            {
                new KeyValuePair<string, string>("f", "json"),
                new KeyValuePair<string, string>("where", Clause(where)),
                new KeyValuePair<string, string>("outFields", "GlobalID"),
                new KeyValuePair<string, string>("returnGeometry", "false"),
                new KeyValuePair<string, string>("orderByFields", "GlobalID ASC"),
                new KeyValuePair<string, string>("resultOffset", (page * PageSize).ToString(System.Globalization.CultureInfo.InvariantCulture)),
                new KeyValuePair<string, string>("resultRecordCount", PageSize.ToString(System.Globalization.CultureInfo.InvariantCulture)),
            }, ct).ConfigureAwait(false);
            ThrowIfError(doc);
            var name = doc.TryGetProperty("globalIdFieldName", out var g) && g.ValueKind == JsonValueKind.String ? g.GetString()! : "GlobalID";
            if (!doc.TryGetProperty("features", out var features) || features.ValueKind != JsonValueKind.Array)
                throw new PortalException("GratisGIS did not answer the query with a list of rows.");
            foreach (var f in features.EnumerateArray())
            {
                string? id = null;
                if (f.ValueKind == JsonValueKind.Object && f.TryGetProperty("attributes", out var a) && a.ValueKind == JsonValueKind.Object)
                    foreach (var p in a.EnumerateObject())
                        if (string.Equals(p.Name, name, StringComparison.OrdinalIgnoreCase) && p.Value.ValueKind == JsonValueKind.String) id = p.Value.GetString();
                // A row with no id is not skipped: the proof refuses a list with a blank id.
                ids.Add(id ?? "");
            }
            var more = doc.TryGetProperty("exceededTransferLimit", out var x) && x.ValueKind == JsonValueKind.True;
            if (!more) return ids;
            if (features.GetArrayLength() == 0) throw new PortalException("GratisGIS said there were more rows but sent none.");
        }
    }

    public async Task<long> CountShownAsync(string where, CancellationToken ct)
    {
        var doc = await _client.JsonAsync(HttpMethod.Get, _path, null, new[]
        {
            new KeyValuePair<string, string>("f", "json"),
            new KeyValuePair<string, string>("where", Clause(where)),
            new KeyValuePair<string, string>("returnCountOnly", "true"),
        }, ct).ConfigureAwait(false);
        ThrowIfError(doc);
        if (doc.TryGetProperty("count", out var c) && c.ValueKind == JsonValueKind.Number && c.TryGetInt64(out var n) && n >= 0) return n;
        throw new PortalException("GratisGIS did not give a count.");
    }

    public Task<IReadOnlyCollection<string>> IdsAllAsync(CancellationToken ct) => IdsShownAsync("", ct);
    public Task<long> CountAllAsync(CancellationToken ct) => CountShownAsync("", ct);
}
