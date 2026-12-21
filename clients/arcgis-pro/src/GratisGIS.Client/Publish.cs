// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;
using System.Text.RegularExpressions;

namespace GratisGIS.Client.Publish;

public sealed record ProbeField(string Name, string Type);
public sealed record ProbeLayer(string Name, string? GeometryType, IReadOnlyList<ProbeField> Fields, long FeatureCount);
public sealed record StageResult(string StagingId, IReadOnlyList<ProbeLayer> Layers);

public sealed record ImportJob(string Id, string Status, long? TotalFeatures, long ProcessedFeatures, string? ErrorMessage)
{
    public bool IsTerminal => Status is "succeeded" or "failed" or "cancelled";
    public double? Fraction => TotalFeatures is > 0 ? Math.Clamp((double)ProcessedFeatures / TotalFeatures.Value, 0, 1) : null;

    public static ImportJob FromJson(JsonElement e)
    {
        string? S(string n) => e.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        long? L(string n) => e.TryGetProperty(n, out var v) && v.TryGetInt64(out var l) ? l : null;
        return new ImportJob(S("id") ?? throw new FormatException("Import job had no id."), S("status") ?? "queued", L("totalFeatures"), L("processedFeatures") ?? 0, S("errorMessage"));
    }
}

/// <summary>
/// The portal-side schema vocabulary (data_layer v3). Ported from the QGIS
/// plugin's publish/vector.py so both clients build identical items.
/// </summary>
public static class DataLayerEnvelope
{
    private static readonly Regex BadChars = new("[^a-z0-9_]+", RegexOptions.Compiled);

    /// <summary>A layer id that is safe in URLs and SQL identifiers: [a-z0-9_], at most 40 chars, no leading digit.</summary>
    public static string SanitizeLayerId(string? raw, string fallback = "layer")
    {
        if (string.IsNullOrWhiteSpace(raw)) return fallback;
        var s = BadChars.Replace(raw.Trim().ToLowerInvariant(), "_").Trim('_');
        if (s.Length == 0) return fallback;
        if (char.IsDigit(s[0])) s = "l_" + s;
        if (s.Length > 40) s = s[..40].TrimEnd('_');
        return s.Length == 0 ? fallback : s;
    }

    public static string NormalizeFieldType(string? raw) => (raw ?? "").ToLowerInvariant() switch
    {
        "string" or "text" => "string",
        "number" or "int" or "integer" or "long" or "double" or "float" or "real" or "smallinteger" or "biginteger" => "number",
        "boolean" or "bool" => "boolean",
        "date" or "datetime" or "dateonly" or "timeonly" or "timestampoffset" => "date",
        _ => "string",
    };

    public static string? NormalizeGeometry(string? raw) => (raw ?? "").ToLowerInvariant() switch
    {
        "point" or "multipoint" => "point",
        "line" or "polyline" or "linestring" or "multilinestring" => "line",
        "polygon" or "multipolygon" => "polygon",
        _ => null,
    };

    /// <summary>One v3 layer (a dictionary, ready to serialize) from a probe result.</summary>
    public static Dictionary<string, object?> LayerFromProbe(ProbeLayer probe, string? layerId = null, string? title = null) => new()
    {
        ["id"] = layerId ?? SanitizeLayerId(probe.Name),
        ["title"] = string.IsNullOrWhiteSpace(title) ? probe.Name : title,
        ["geometryType"] = NormalizeGeometry(probe.GeometryType),
        ["fields"] = probe.Fields
            .Where(f => !string.IsNullOrWhiteSpace(f.Name))
            .Select(f => new Dictionary<string, object?> { ["name"] = f.Name.Trim(), ["type"] = NormalizeFieldType(f.Type), ["label"] = f.Name.Trim(), ["nullable"] = true })
            .ToList(),
    };

    public static Dictionary<string, object?> Build(IEnumerable<Dictionary<string, object?>> layers) => new() { ["version"] = 3, ["layers"] = layers.ToList() };
}

public static class PublishApi
{
    public static async Task<StageResult> StageAsync(PortalClient c, string fileName, Stream file, CancellationToken ct = default)
    {
        var r = await c.UploadAsync("/ingest/stage", "file", fileName, file, ct).ConfigureAwait(false);
        var id = r.TryGetProperty("stagingId", out var s) && s.GetString() is { Length: > 0 } sid ? sid : throw new FormatException("The portal did not return a staging id.");
        var layers = new List<ProbeLayer>();
        if (r.TryGetProperty("layers", out var arr) && arr.ValueKind == JsonValueKind.Array)
            foreach (var l in arr.EnumerateArray())
            {
                var fields = new List<ProbeField>();
                if (l.TryGetProperty("fields", out var fa) && fa.ValueKind == JsonValueKind.Array)
                    foreach (var f in fa.EnumerateArray())
                        fields.Add(new ProbeField(f.GetProperty("name").GetString() ?? "", f.TryGetProperty("type", out var ft) ? ft.GetString() ?? "string" : "string"));
                layers.Add(new ProbeLayer(
                    l.GetProperty("name").GetString() ?? "layer",
                    l.TryGetProperty("geometryType", out var g) && g.ValueKind == JsonValueKind.String ? g.GetString() : null,
                    fields,
                    l.TryGetProperty("featureCount", out var fc) && fc.TryGetInt64(out var n) ? n : 0));
            }
        return new StageResult(id, layers);
    }

    public static async Task<ImportJob> EnqueueAsync(PortalClient c, string itemId, string layerId, string stagingId, string sourceLayerName, string mode = "replace", CancellationToken ct = default) =>
        ImportJob.FromJson(await c.JsonAsync(HttpMethod.Post, $"/items/{itemId}/layers/{layerId}/import-jobs",
            new { stagingId, sourceLayerName, mode }, null, ct).ConfigureAwait(false));

    public static async Task<ImportJob> GetJobAsync(PortalClient c, string jobId, CancellationToken ct = default) =>
        ImportJob.FromJson(await c.JsonAsync(HttpMethod.Get, $"/import-jobs/{jobId}", null, null, ct).ConfigureAwait(false));

    public static async Task<ImportJob> CancelJobAsync(PortalClient c, string jobId, CancellationToken ct = default) =>
        ImportJob.FromJson(await c.JsonAsync(HttpMethod.Post, $"/import-jobs/{jobId}/cancel", null, null, ct).ConfigureAwait(false));
}

public sealed record PublishOutcome(string ItemId, string Title, IReadOnlyList<string> LayerIds, IReadOnlyList<ImportJob> Jobs);

public sealed class NoLayersProbedException : Exception
{
    public NoLayersProbedException() : base("The portal read the file and found no layers in it. Check the layer for invalid geometry and try again.") { }
}

/// <summary>
/// Publish one exported file as a data layer: stage, build the schema from
/// what the portal probed, create the item, enqueue the import, and wait.
/// The export itself is a callback so this stays free of Esri assemblies.
/// </summary>
public sealed class PublishPipeline
{
    private readonly PortalClient _c;
    private readonly ItemsApi _items;
    public PublishPipeline(PortalClient client) { _c = client; _items = new ItemsApi(client); }

    public async Task<PublishOutcome> PublishFileAsync(
        string filePath, string title, string? description, string access, IProgress<(double Percent, string Message)>? progress,
        TimeSpan? pollEvery = null, CancellationToken ct = default)
    {
        progress?.Report((5, "Uploading the layer"));
        StageResult staged;
        await using (var fs = File.OpenRead(filePath))
            staged = await PublishApi.StageAsync(_c, Path.GetFileName(filePath), fs, ct).ConfigureAwait(false);
        if (staged.Layers.Count == 0) throw new NoLayersProbedException();
        progress?.Report((40, "Creating the portal item"));

        var layers = staged.Layers.Select(p => DataLayerEnvelope.LayerFromProbe(p)).ToList();
        var item = await _items.CreateAsync("data_layer", title, DataLayerEnvelope.Build(layers), description, access, ct).ConfigureAwait(false);
        var jobs = new List<ImportJob>();
        try
        {
            for (var i = 0; i < layers.Count; i++)
                jobs.Add(await PublishApi.EnqueueAsync(_c, item.Id, (string)layers[i]["id"]!, staged.StagingId, staged.Layers[i].Name, "replace", ct).ConfigureAwait(false));
            jobs = await WaitAsync(jobs, progress, pollEvery ?? TimeSpan.FromSeconds(1), ct).ConfigureAwait(false);
        }
        catch
        {
            // Never leave a half-made item behind.
            try { await _items.DeleteAsync(item.Id, CancellationToken.None).ConfigureAwait(false); } catch { /* best effort */ }
            throw;
        }
        return new PublishOutcome(item.Id, item.Title, layers.Select(l => (string)l["id"]!).ToList(), jobs);
    }

    private async Task<List<ImportJob>> WaitAsync(List<ImportJob> jobs, IProgress<(double, string)>? progress, TimeSpan every, CancellationToken ct)
    {
        while (true)
        {
            if (ct.IsCancellationRequested)
            {
                foreach (var j in jobs.Where(j => !j.IsTerminal))
                    try { await PublishApi.CancelJobAsync(_c, j.Id, CancellationToken.None).ConfigureAwait(false); } catch { /* ignore */ }
                ct.ThrowIfCancellationRequested();
            }
            var next = new List<ImportJob>();
            foreach (var j in jobs) next.Add(j.IsTerminal ? j : await PublishApi.GetJobAsync(_c, j.Id, ct).ConfigureAwait(false));
            jobs = next;
            var failed = jobs.FirstOrDefault(j => j.Status is "failed" or "cancelled");
            if (failed is not null)
                throw new PortalException(failed.ErrorMessage is { Length: > 0 } m ? $"The portal could not import the layer: {m}" : "The portal could not import the layer.");
            var fractions = jobs.Select(j => j.IsTerminal ? 1.0 : j.Fraction ?? 0.0).ToList();
            progress?.Report((50 + 50 * fractions.Average(), "Importing features"));
            if (jobs.All(j => j.IsTerminal)) return jobs;
            // A cancel during the wait falls through to the top of the loop, which cancels the jobs.
            try { await Task.Delay(every, ct).ConfigureAwait(false); } catch (OperationCanceledException) { }
        }
    }
}

/// <summary>
/// A portal map from a list of layers already on the portal. Symbology is
/// the portal's default for v1; carrying Pro styling over is a later,
/// server-side slice (see the plan).
/// </summary>
public static class MapBuilder
{
    public sealed record MapLayer(string Title, string ItemId, string? LayerKey, bool Visible = true, double Opacity = 1.0);

    /// <param name="layers">Bottom of the drawing order first, the same order Pro's contents pane shows reversed.</param>
    public static Dictionary<string, object?> Build(IEnumerable<MapLayer> layers, double centerLng, double centerLat, double zoom) => new()
    {
        ["version"] = 1,
        ["basemap"] = "",
        ["layers"] = layers.Select(l =>
        {
            var source = new Dictionary<string, object?> { ["kind"] = "data-layer", ["itemId"] = l.ItemId };
            if (!string.IsNullOrEmpty(l.LayerKey)) source["layerKey"] = l.LayerKey;
            return new Dictionary<string, object?>
            {
                ["id"] = "pro-" + DataLayerEnvelope.SanitizeLayerId(l.Title),
                ["title"] = l.Title,
                ["visible"] = l.Visible,
                ["opacity"] = Math.Clamp(l.Opacity, 0, 1),
                ["source"] = source,
            };
        }).ToList(),
        ["view"] = new Dictionary<string, object?> { ["center"] = new[] { centerLng, centerLat }, ["zoom"] = Math.Clamp(zoom, 0, 22) },
    };

    /// <summary>Web Mercator zoom for a map scale denominator at a latitude (96 dpi screen).</summary>
    public static double ZoomForScale(double scale, double latitudeDeg)
    {
        if (scale <= 0) return 2;
        const double z0 = 559082264.0287178;
        var lat = Math.Clamp(latitudeDeg, -85.051129, 85.051129);
        var z = Math.Log2(z0 * Math.Cos(lat * Math.PI / 180) / scale);
        return Math.Clamp(z, 0, 22);
    }
}
