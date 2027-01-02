// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: written from the Pro SDK reference without Pro to compile in.
using ArcGIS.Core.Data;
using ArcGIS.Desktop.Framework.Threading.Tasks;
using ArcGIS.Desktop.Mapping;
using GratisGIS.Client.Move;

namespace GratisGIS.ProAddIn;

/// <summary>
/// The SDE side of the definition query proof. It reads the layer's feature class directly (so the layer's own definition query does not hide rows from the
/// "all rows" reads) with the where clause it is given, and it only reads. Ids are the GlobalIDs, as text.
/// </summary>
internal sealed class ProQuerySide : IQueryRowSide
{
    private readonly FeatureLayer _layer;
    private readonly string _gid;

    private ProQuerySide(FeatureLayer layer, string gid) { _layer = layer; _gid = gid; }

    public static Task<ProQuerySide> CreateAsync(FeatureLayer layer) => QueuedTask.Run(() =>
    {
        using var fc = layer.GetFeatureClass();
        using var def = fc.GetDefinition();
        if (!def.HasGlobalID()) throw new InvalidOperationException("The layer has no GlobalID field, so its rows cannot be paired with the copy.");
        return new ProQuerySide(layer, def.GetGlobalIDField());
    });

    private static QueryFilter Filter(string where, string gid) => new() { WhereClause = where ?? "", SubFields = gid };

    public Task<IReadOnlyCollection<string>> IdsShownAsync(string where, CancellationToken ct) => QueuedTask.Run(() =>
    {
        var ids = new List<string>();
        using var fc = _layer.GetFeatureClass();
        using var cursor = fc.Search(Filter(where, _gid), false);
        while (cursor.MoveNext())
        {
            ct.ThrowIfCancellationRequested();
            using var r = cursor.Current;
            var v = r[_gid];
            ids.Add(v is null or DBNull ? "" : v.ToString()!.Trim('{', '}').ToLowerInvariant());
        }
        return (IReadOnlyCollection<string>)ids;
    });

    public Task<long> CountShownAsync(string where, CancellationToken ct) => QueuedTask.Run(() =>
    {
        using var fc = _layer.GetFeatureClass();
        return (long)fc.GetCount(Filter(where, _gid));
    });

    public Task<IReadOnlyCollection<string>> IdsAllAsync(CancellationToken ct) => IdsShownAsync("", ct);
    public Task<long> CountAllAsync(CancellationToken ct) => CountShownAsync("", ct);
}
