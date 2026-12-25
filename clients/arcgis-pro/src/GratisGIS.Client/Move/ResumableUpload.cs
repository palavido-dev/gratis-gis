// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Diagnostics;
using System.Text.Json;
using GratisGIS.Client.Publish;

namespace GratisGIS.Client.Move;

/// <summary>What the add-in remembers about an upload that is not finished, so a dropped connection or a closed Pro continues it.</summary>
public sealed record SavedUpload(string Handle);

public interface IUploadMemory
{
    SavedUpload? Load(string key);
    void Save(string key, SavedUpload upload);
    void Clear(string key);
}

/// <summary>Remembers nothing between runs of the add-in. Used by the tests and where no folder is available.</summary>
public sealed class InMemoryUploadMemory : IUploadMemory
{
    private readonly Dictionary<string, SavedUpload> _d = new();
    public SavedUpload? Load(string key) => _d.TryGetValue(key, out var v) ? v : null;
    public void Save(string key, SavedUpload upload) => _d[key] = upload;
    public void Clear(string key) => _d.Remove(key);
}

/// <summary>Where the resume file lives: the person's own local app data folder, never a shared one.</summary>
public static class UploadMemoryPath
{
    public static string Default() => For(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData));

    public static string For(string localAppData) => Path.Combine(localAppData, "GratisGIS", "ArcGISPro", "uploads.json");
}

/// <summary>A small JSON file in the add-in's own folder. A damaged file is treated as empty: the upload starts over.</summary>
public sealed class FileUploadMemory : IUploadMemory
{
    private readonly string _path;
    private readonly object _gate = new();
    public FileUploadMemory(string path) => _path = path;

    private Dictionary<string, string> Read()
    {
        try { return File.Exists(_path) ? JsonSerializer.Deserialize<Dictionary<string, string>>(File.ReadAllText(_path)) ?? new() : new(); }
        catch (Exception ex) when (ex is JsonException or IOException or UnauthorizedAccessException) { return new(); }
    }

    private void Write(Dictionary<string, string> d)
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(_path)!);
            File.WriteAllText(_path, JsonSerializer.Serialize(d));
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { /* resuming is a convenience; losing it must not stop the upload */ }
    }

    public SavedUpload? Load(string key) { lock (_gate) return Read().TryGetValue(key, out var h) ? new SavedUpload(h) : null; }
    public void Save(string key, SavedUpload upload) { lock (_gate) { var d = Read(); d[key] = upload.Handle; Write(d); } }
    public void Clear(string key) { lock (_gate) { var d = Read(); if (d.Remove(key)) Write(d); } }
}

/// <summary>A part that storage refused or that never arrived.</summary>
public sealed class PartPutException : Exception
{
    public int? Status { get; }
    public PartPutException(int? status, Exception? inner = null) : base(status is null ? "A part of the upload did not arrive." : $"A part of the upload was refused (HTTP {status}).", inner) => Status = status;
}

/// <summary>Sends one part to its presigned address. The address already carries the permission, so no sign-in header goes with it.</summary>
public interface IPartPutter
{
    Task PutAsync(string url, ReadOnlyMemory<byte> body, CancellationToken ct);
}

public sealed class HttpPartPutter : IPartPutter
{
    private readonly HttpClient _http;
    public HttpPartPutter(HttpClient http) => _http = http;

    public async Task PutAsync(string url, ReadOnlyMemory<byte> body, CancellationToken ct)
    {
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Put, url) { Content = new ReadOnlyMemoryContent(body) };
            using var res = await _http.SendAsync(req, ct).ConfigureAwait(false);
            if (!res.IsSuccessStatusCode) throw new PartPutException((int)res.StatusCode);
        }
        catch (HttpRequestException ex) { throw new PartPutException(null, ex); }
    }
}

/// <summary>Progress of an upload. <see cref="Checking"/> is true while the file is read to check it (before anything is sent).</summary>
public sealed record UploadProgress(long BytesUploaded, long TotalBytes, bool Resumed, bool Checking = false);

/// <summary>
/// The portal's resumable import upload (the same one the web app uses): ask for an upload, send the file in
/// parts straight to storage with presigned addresses, a few at a time, retry a part that fails, and when every
/// part is in let the portal stage the file. The upload's handle is remembered by file name, size and time, so a
/// dropped connection or a restart continues with the parts the portal already has.
/// </summary>
public sealed class ResumableUploader
{
    public static readonly TimeSpan[] DefaultRetryDelays = { TimeSpan.FromSeconds(1), TimeSpan.FromSeconds(3), TimeSpan.FromSeconds(8), TimeSpan.FromSeconds(15) };
    /// <summary>Presigned addresses last an hour. Ask again well before that.</summary>
    public static readonly TimeSpan UrlMaxAge = TimeSpan.FromMinutes(45);
    private const int SignBatch = 16;
    /// <summary>The portal's stable code for a finished file whose SHA-256 differs from the one declared at start.</summary>
    public const string UploadContentMismatchCode = "upload_content_mismatch";

    private readonly PortalClient _c;
    private readonly IPartPutter _put;
    private readonly IUploadMemory _memory;
    private readonly int _concurrency;
    private readonly TimeSpan[] _retry;
    private readonly Func<TimeSpan, CancellationToken, Task> _delay;
    private readonly Func<DateTimeOffset> _now;

    public ResumableUploader(PortalClient client, IPartPutter putter, IUploadMemory memory, int concurrency = 4,
        TimeSpan[]? retryDelays = null, Func<TimeSpan, CancellationToken, Task>? delay = null, Func<DateTimeOffset>? now = null)
    {
        _c = client; _put = putter; _memory = memory; _concurrency = Math.Max(1, concurrency);
        _retry = retryDelays ?? DefaultRetryDelays;
        _delay = delay ?? ((d, ct) => Task.Delay(d, ct));
        _now = now ?? (() => DateTimeOffset.UtcNow);
    }

    /// <summary>Calls the handler on the spot, in order. <see cref="Progress{T}"/> posts each report to the thread pool, so a "checking" report could arrive after the later upload reports and put old words on the screen. The caller's own IProgress decides how to reach its UI thread, as it does for every other report here.</summary>
    private sealed class DirectProgress<T>(Action<T> handler) : IProgress<T>
    {
        public void Report(T value) => handler(value);
    }

    private sealed record Started(string Handle, long Size, long PartSize, int PartCount);

    public async Task<StageResult> UploadAsync(string filePath, IProgress<UploadProgress>? progress = null, CancellationToken ct = default)
    {
        progress = SafeProgress<UploadProgress>.Wrap(progress);
        var info = new FileInfo(filePath);
        if (!info.Exists) throw new FileNotFoundException("The file to upload is not there.", filePath);
        // The file's own SHA-256 is part of the key, so a file rewritten under the same name, size and time never
        // continues an upload that holds parts of the older bytes. The portal checks the finished file against it too.
        var sha = await Sha256Async(info.FullName, ct, progress is null ? null : new DirectProgress<long>(n => progress.Report(new UploadProgress(n, info.Length, false, Checking: true)))).ConfigureAwait(false);
        var key = $"{_c.PortalUrl}|{info.FullName}|{info.Length}|{info.LastWriteTimeUtc.Ticks}|{sha}";
        Started? up = null;
        var done = new HashSet<int>();
        var resumed = false;

        if (_memory.Load(key) is { } saved)
        {
            try
            {
                var s = await _c.JsonAsync(HttpMethod.Post, "/ingest/upload/status", new { handle = saved.Handle }, null, ct).ConfigureAwait(false);
                var started = new Started(saved.Handle, L(s, "sizeBytes"), L(s, "partSize"), (int)L(s, "partCount"));
                if (started.Size == info.Length && started.PartSize > 0 && started.PartCount > 0)
                {
                    up = started;
                    resumed = true;
                    if (s.TryGetProperty("uploadedParts", out var parts) && parts.ValueKind == JsonValueKind.Array)
                        foreach (var p in parts.EnumerateArray())
                            if (p.TryGetProperty("partNumber", out var n) && n.TryGetInt32(out var pn) && p.TryGetProperty("size", out var sz) && sz.TryGetInt64(out var psz)
                                && psz == PartLength(started, pn)) done.Add(pn);
                }
                else _memory.Clear(key);
            }
            catch (PortalException ex) when (ex.StatusCode is 400 or 403 or 404)
            {
                _memory.Clear(key); // the portal no longer knows this upload: start again
            }
        }

        if (up is null)
        {
            JsonElement s;
            try { s = await _c.JsonAsync(HttpMethod.Post, "/ingest/upload/start", new { fileName = info.Name, sizeBytes = info.Length, sha256 = sha }, null, ct).ConfigureAwait(false); }
            catch (PortalException ex) when (PortalTooOldException.IsUnknownField(ex)) { throw new PortalTooOldException(ex); }
            up = new Started(S(s, "handle") ?? throw new FormatException("The portal did not return an upload handle."), info.Length, L(s, "partSize"), (int)L(s, "partCount"));
            if (up.PartSize <= 0 || up.PartCount <= 0) throw new FormatException("The portal did not say how to split the upload.");
            _memory.Save(key, new SavedUpload(up.Handle));
        }

        long uploaded = done.Sum(n => PartLength(up, n));
        progress?.Report(new UploadProgress(uploaded, up.Size, resumed));
        var pending = Enumerable.Range(1, up.PartCount).Where(n => !done.Contains(n)).ToList();

        try
        {
            using var gate = new SemaphoreSlim(_concurrency);
            for (var i = 0; i < pending.Count; i += SignBatch)
            {
                ct.ThrowIfCancellationRequested();
                var batch = pending.Skip(i).Take(SignBatch).ToList();
                var urls = await SignAsync(up, batch, ct).ConfigureAwait(false);
                var tasks = batch.Select(async n =>
                {
                    await gate.WaitAsync(ct).ConfigureAwait(false);
                    try
                    {
                        await SendPartAsync(up, info.FullName, n, urls[n], ct).ConfigureAwait(false);
                        var total = Interlocked.Add(ref uploaded, PartLength(up, n));
                        progress?.Report(new UploadProgress(total, up.Size, resumed));
                    }
                    finally { gate.Release(); }
                }).ToList();
                try { await Task.WhenAll(tasks).ConfigureAwait(false); }
                catch
                {
                    // Let the other parts of this batch finish or stop before the error leaves.
                    foreach (var t in tasks) try { await t.ConfigureAwait(false); } catch { }
                    throw;
                }
            }

            JsonElement r;
            try { r = await _c.JsonAsync(HttpMethod.Post, "/ingest/upload/complete", new { handle = up.Handle }, null, ct).ConfigureAwait(false); }
            catch (PortalException ex) when (ex.StatusCode == 409 && ex.Code == UploadContentMismatchCode)
            {
                _memory.Clear(key); // the stored parts do not make this file: the next try starts from the beginning
                throw;
            }
            var result = PublishApi.ParseStage(r);
            _memory.Clear(key);
            return result;
        }
        catch (OperationCanceledException)
        {
            // The person stopped it: drop the upload and the parts stored for it.
            try { await _c.JsonAsync(HttpMethod.Post, "/ingest/upload/abort", new { handle = up.Handle }, null, CancellationToken.None).ConfigureAwait(false); } catch { /* the portal drops it itself in time */ }
            _memory.Clear(key);
            throw;
        }
        // Any other failure keeps the handle, so the next try continues with the parts that are in.
    }

    /// <summary>SHA-256 of the whole file as 64 lowercase hex digits.</summary>
    public static async Task<string> Sha256Async(string path, CancellationToken ct = default, IProgress<long>? bytesRead = null)
    {
        await using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 1 << 16, useAsync: true);
        using var h = System.Security.Cryptography.IncrementalHash.CreateHash(System.Security.Cryptography.HashAlgorithmName.SHA256);
        var buf = new byte[1 << 20];
        long total = 0;
        var lastReport = Stopwatch.StartNew();
        int n;
        while ((n = await fs.ReadAsync(buf.AsMemory(), ct).ConfigureAwait(false)) > 0)
        {
            h.AppendData(buf, 0, n);
            total += n;
            // A few reports a second is plenty; the last one always goes out.
            if (bytesRead is not null && lastReport.ElapsedMilliseconds >= 250) { bytesRead.Report(total); lastReport.Restart(); }
        }
        bytesRead?.Report(total);
        return Convert.ToHexString(h.GetHashAndReset()).ToLowerInvariant();
    }

    private sealed record Signed(string Url, DateTimeOffset At);

    private async Task<Dictionary<int, Signed>> SignAsync(Started up, IReadOnlyList<int> parts, CancellationToken ct)
    {
        var r = await _c.JsonAsync(HttpMethod.Post, "/ingest/upload/sign", new { handle = up.Handle, partNumbers = parts }, null, ct).ConfigureAwait(false);
        var now = _now();
        var map = new Dictionary<int, Signed>();
        if (r.TryGetProperty("parts", out var arr) && arr.ValueKind == JsonValueKind.Array)
            foreach (var p in arr.EnumerateArray())
                if (p.TryGetProperty("partNumber", out var n) && n.TryGetInt32(out var pn) && S(p, "url") is { Length: > 0 } url) map[pn] = new Signed(url, now);
        foreach (var n in parts) if (!map.ContainsKey(n)) throw new FormatException($"The portal gave no address for part {n}.");
        return map;
    }

    private async Task SendPartAsync(Started up, string path, int partNumber, Signed first, CancellationToken ct)
    {
        var bytes = await ReadPartAsync(path, up, partNumber, ct).ConfigureAwait(false);
        var signed = first;
        var attempt = 0;
        var resigned = false;
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            if (_now() - signed.At > UrlMaxAge) signed = (await SignAsync(up, new[] { partNumber }, ct).ConfigureAwait(false))[partNumber];
            try
            {
                await _put.PutAsync(signed.Url, bytes, ct).ConfigureAwait(false);
                return;
            }
            catch (PartPutException ex)
            {
                // An address that expired or was refused gets one new address before it counts as a failed try.
                if (ex.Status == 403 && !resigned)
                {
                    resigned = true;
                    signed = (await SignAsync(up, new[] { partNumber }, ct).ConfigureAwait(false))[partNumber];
                    continue;
                }
                if (attempt >= _retry.Length)
                    throw new PortalException($"Part {partNumber} of {up.PartCount} could not be uploaded. Run it again to continue where it stopped.", ex.Status, ex);
                await _delay(_retry[attempt++], ct).ConfigureAwait(false);
            }
        }
    }

    private static long PartLength(Started up, int partNumber) => Math.Min(up.PartSize, up.Size - (long)(partNumber - 1) * up.PartSize);

    private static async Task<byte[]> ReadPartAsync(string path, Started up, int partNumber, CancellationToken ct)
    {
        var len = checked((int)PartLength(up, partNumber));
        var buf = new byte[len];
        await using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 1, useAsync: true);
        fs.Seek((long)(partNumber - 1) * up.PartSize, SeekOrigin.Begin);
        var read = 0;
        while (read < len)
        {
            var n = await fs.ReadAsync(buf.AsMemory(read, len - read), ct).ConfigureAwait(false);
            if (n == 0) throw new IOException("The file changed while it was being uploaded.");
            read += n;
        }
        return buf;
    }

    private static string? S(JsonElement e, string n) => e.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
    private static long L(JsonElement e, string n) => e.TryGetProperty(n, out var v) && v.TryGetInt64(out var l) ? l : 0;
}
