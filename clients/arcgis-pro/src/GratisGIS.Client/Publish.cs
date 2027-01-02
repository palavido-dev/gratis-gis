// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;
using GratisGIS.Client.Style;
using System.Text.RegularExpressions;

namespace GratisGIS.Client.Publish;

public sealed record ProbeField(string Name, string Type);
public sealed record ProbeLayer(string Name, string? GeometryType, IReadOnlyList<ProbeField> Fields, long FeatureCount);
public sealed record StageResult(string StagingId, IReadOnlyList<ProbeLayer> Layers);

public sealed record ImportJob(string Id, string Status, long? TotalFeatures, long ProcessedFeatures, string? ErrorMessage, bool CancelRequested = false, string? LastHeartbeat = null, string? Warning = null, long? InsertedFeatures = null)
{
    public bool IsTerminal => Status is "succeeded" or "failed" or "cancelled";
    public double? Fraction => TotalFeatures is > 0 ? Math.Clamp((double)ProcessedFeatures / TotalFeatures.Value, 0, 1) : null;

    public static ImportJob FromJson(JsonElement e)
    {
        string? S(string n) => e.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        long? L(string n) => e.TryGetProperty(n, out var v) && v.TryGetInt64(out var l) ? l : null;
        return new ImportJob(S("id") ?? throw new FormatException("Import job had no id."), S("status") ?? "queued", L("totalFeatures"), L("processedFeatures") ?? 0, S("errorMessage"),
            e.TryGetProperty("cancelRequested", out var cr) && cr.ValueKind == JsonValueKind.True, S("lastHeartbeatAt"), S("warning"), L("insertedFeatures"));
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

/// <summary>
/// The portal lets one person have one import running at a time (and two across the whole server), and answers HTTP 429 when a
/// second is asked for. Asking again a little later is the right answer: it is never a reason to stop a publish that is still whole.
/// Only 429 is retried. A timeout is not, because the first request may still be running.
/// </summary>
public static class BusyRetry
{
    public static readonly TimeSpan[] DefaultWaits = new[] { 3, 5, 10, 15, 20, 30, 30 }.Select(s => TimeSpan.FromSeconds(s)).ToArray();

    public static async Task<T> RunAsync<T>(Func<Task<T>> call, Action<string>? waiting, IReadOnlyList<TimeSpan>? waits, Func<TimeSpan, CancellationToken, Task>? delay, CancellationToken ct)
    {
        waits ??= DefaultWaits;
        delay ??= (t, c) => Task.Delay(t, c);
        for (var i = 0; ; i++)
        {
            try { return await call().ConfigureAwait(false); }
            catch (PortalException e) when (e.StatusCode == 429 && !e.TimedOut)
            {
                if (i >= waits.Count)
                    throw new PortalException("The portal is still busy with another import after waiting " + (int)waits.Sum(w => w.TotalSeconds) + " seconds. Try again in a few minutes.", 429, e) { Code = e.Code };
                waiting?.Invoke(i == 0 ? "Waiting for another import on the portal to finish" : "Still waiting for another import on the portal to finish");
                await delay(waits[i], ct).ConfigureAwait(false);
            }
        }
    }
}

public static class PublishApi
{
    /// <param name="waiting">Told what the add-in is waiting for when the portal says another import is running. The portal lets one person run one at a time.</param>
    public static async Task<StageResult> StageAsync(PortalClient c, string fileName, Func<Stream> openFile, CancellationToken ct = default, Action<string>? waiting = null)
    {
        var r = await BusyRetry.RunAsync(() => c.UploadAsync("/ingest/stage", "file", fileName, openFile, ct), waiting, null, null, ct).ConfigureAwait(false);
        return ParseStage(r);
    }

    /// <summary>The staged file and its probed layers, as both the plain and the resumable upload answer.</summary>
    public static StageResult ParseStage(JsonElement r)
    {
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

    /// <summary>
    /// A move's copy: a replace that keeps the source's own ids (<paramref name="idColumn"/>, the GlobalID) and always
    /// refuses to run over a layer that anyone has edited since the last copy. <paramref name="runId"/> makes a repeated
    /// request return the job already queued or running instead of queuing a second one.
    /// </summary>
    public static async Task<ImportJob> EnqueueMoveCopyAsync(PortalClient c, string itemId, string layerId, string stagingId, string sourceLayerName, string idColumn, string? runId = null, CancellationToken ct = default) =>
        ImportJob.FromJson(await c.JsonAsync(HttpMethod.Post, $"/items/{itemId}/layers/{layerId}/import-jobs",
            new { stagingId, sourceLayerName, mode = "replace", idColumn, replaceOnlyIfUnedited = true, runId = string.IsNullOrEmpty(runId) ? null : runId }, null, ct).ConfigureAwait(false));

    /// <summary>The jobs one copy run made on a layer (queued, running or succeeded), newest first. Needs the portal that has the run listing.</summary>
    public static async Task<IReadOnlyList<ImportJob>> ListRunJobsAsync(PortalClient c, string itemId, string layerId, string runId, CancellationToken ct = default)
    {
        var e = await c.JsonAsync(HttpMethod.Get, $"/items/{Uri.EscapeDataString(itemId)}/layers/{Uri.EscapeDataString(layerId)}/import-jobs?runId={Uri.EscapeDataString(runId)}", null, null, ct).ConfigureAwait(false);
        var list = new List<ImportJob>();
        if (e.ValueKind == JsonValueKind.Array) foreach (var j in e.EnumerateArray()) list.Add(ImportJob.FromJson(j));
        return list;
    }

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
        TimeSpan? pollEvery = null, CancellationToken ct = default, Action<string>? itemCreated = null)
    {
        progress?.Report((5, "Uploading the layer"));
        var staged = await PublishApi.StageAsync(_c, Path.GetFileName(filePath), () => File.OpenRead(filePath), ct, m => progress?.Report((5, m))).ConfigureAwait(false);
        if (staged.Layers.Count == 0) throw new NoLayersProbedException();
        progress?.Report((40, "Creating the portal item"));

        var layers = staged.Layers.Select(p => DataLayerEnvelope.LayerFromProbe(p)).ToList();
        var item = await _items.CreateAsync("data_layer", title, DataLayerEnvelope.Build(layers), description, access, ct).ConfigureAwait(false);
        itemCreated?.Invoke(item.Id);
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
/// A portal map document (MapData in packages/shared-types/src/map.ts). The portal
/// does not fill in missing blocks, so every layer carries the same defaults the
/// map editor gives a new layer. A layer's translated Pro style (see CimStyle) replaces them when given.
/// </summary>
public static class MapBuilder
{
    /// <param name="LayerKey">The layer's id inside the data layer item (data.layers[n].id). Required.</param>
    public sealed record MapLayer(string Title, string ItemId, string LayerKey, bool Visible = true, double Opacity = 1.0, StyleTranslation? Styling = null);

    /// <param name="layers">Top of the drawing order first, which is the order Pro's Contents pane shows.</param>
    public static Dictionary<string, object?> Build(IEnumerable<MapLayer> layers, double centerLng, double centerLat, double zoom)
    {
        var list = layers.ToList();
        return new()
        {
            ["version"] = 1,
            ["basemap"] = "", // the portal swaps in the organization's default basemap
            ["center"] = new[] { centerLng, centerLat },
            ["zoom"] = Math.Clamp(zoom, 0, 22),
            ["bearing"] = 0,
            ["pitch"] = 0,
            ["layers"] = list.Select((l, i) => Layer(l, i)).ToList(),
            ["search"] = new Dictionary<string, object?> { ["enabled"] = true, ["geocoding"] = true },
        };
    }

    private static Dictionary<string, object?> Layer(MapLayer l, int index) => new Dictionary<string, object?>
    {
        // The index keeps two layers with the same title apart.
        ["id"] = $"pro-{index}-{DataLayerEnvelope.SanitizeLayerId(l.Title)}",
        ["title"] = l.Title,
        ["visible"] = l.Visible,
        ["opacity"] = Math.Clamp(l.Opacity, 0, 1),
        ["source"] = new Dictionary<string, object?> { ["kind"] = "data-layer", ["itemId"] = l.ItemId, ["layerKey"] = l.LayerKey },
        ["style"] = new Dictionary<string, object?>
        {
            ["point"] = new Dictionary<string, object?>
            {
                ["color"] = "#6366f1", ["radius"] = 6, ["strokeColor"] = "#ffffff", ["strokeWidth"] = 1.5, ["symbol"] = "circle",
                ["iconName"] = "", ["iconSize"] = 1, ["iconTint"] = true, ["backgroundShape"] = "none", ["backgroundFill"] = "#ffffff",
                ["backgroundStrokeColor"] = "#111827", ["backgroundStrokeWidth"] = 1.5,
            },
            ["line"] = new Dictionary<string, object?> { ["color"] = "#6366f1", ["width"] = 2, ["dashStyle"] = "solid", ["cap"] = "round", ["join"] = "round" },
            ["polygon"] = new Dictionary<string, object?>
            {
                ["fillColor"] = "#6366f1", ["fillOpacity"] = 0.25, ["strokeColor"] = "#4338ca", ["strokeWidth"] = 1.5,
                ["strokeDashStyle"] = "solid", ["strokeCap"] = "round", ["strokeJoin"] = "round",
            },
        },
        ["renderer"] = new Dictionary<string, object?> { ["kind"] = "simple" },
        ["popup"] = new Dictionary<string, object?> { ["enabled"] = true, ["mode"] = "all", ["fields"] = Array.Empty<string>(), ["titleTemplate"] = "", ["bodyTemplate"] = "" },
        ["interactions"] = new Dictionary<string, object?> { ["hoverHighlight"] = true, ["editingEnabled"] = false, ["selectable"] = true },
        ["labels"] = new Dictionary<string, object?>
        {
            ["enabled"] = false, ["template"] = "", ["size"] = 16, ["color"] = "#111827", ["haloColor"] = "#ffffff", ["haloWidth"] = 2.5,
            ["placement"] = "auto", ["anchor"] = "top", ["offsetX"] = 0, ["offsetY"] = 1.1,
        },
        ["search"] = new Dictionary<string, object?> { ["enabled"] = false, ["fields"] = Array.Empty<string>(), ["labelTemplate"] = "" },
        ["filter"] = null,
        ["scale"] = new Dictionary<string, object?>
        {
            ["minZoom"] = null, ["maxZoom"] = null, ["scaleWithZoom"] = true, ["labelsMinZoom"] = null, ["labelsMaxZoom"] = null,
        },
        ["access"] = new Dictionary<string, object?> { ["policy"] = "inherit", ["entries"] = Array.Empty<string>() },
    }.WithStyling(l.Styling);

    /// <summary>Puts a translated Pro style, labels, pop-up and scale range into a layer. A layer with no translation keeps the defaults.</summary>
    private static Dictionary<string, object?> WithStyling(this Dictionary<string, object?> layer, StyleTranslation? t)
    {
        if (t is null) return layer;
        layer["style"] = t.Style;
        layer["renderer"] = t.Renderer;
        layer["popup"] = t.Popup;
        layer["labels"] = t.Labels;
        layer["scale"] = new Dictionary<string, object?>
        {
            ["minZoom"] = t.MinZoom, ["maxZoom"] = t.MaxZoom, ["scaleWithZoom"] = true, ["labelsMinZoom"] = t.LabelsMinZoom, ["labelsMaxZoom"] = t.LabelsMaxZoom,
        };
        return layer;
    }

    /// <summary>
    /// The portal's zoom for a map scale denominator at a latitude: MapLibre zoom on 512 pixel tiles, 96 dpi screen,
    /// the same as <c>zoomForScale</c> in the portal's web-mercator.ts. At 40N, 1:24,000 is 13.2.
    /// </summary>
    public static double ZoomForScale(double scale, double latitudeDeg)
    {
        if (scale <= 0) return 2;
        const double earthCircumference = 40075016.686;
        const double metersPerCssPixel = 0.0254 / 96;
        var lat = Math.Clamp(latitudeDeg, -85.051129, 85.051129);
        var z = Math.Log2(earthCircumference * Math.Cos(lat * Math.PI / 180) / (512 * scale * metersPerCssPixel));
        return Math.Clamp(z, 0, 22);
    }
}
