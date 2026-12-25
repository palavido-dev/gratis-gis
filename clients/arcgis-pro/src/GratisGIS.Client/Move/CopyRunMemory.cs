// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace GratisGIS.Client.Move;

/// <summary>
/// What a copy run knows about itself, kept on this computer so a crash does not lose it. The run id is saved
/// before the first request that uses it. The export's own facts (source point, row count, SHA-256) are saved with
/// it, and the staged file and job as they appear, so a copy that already finished is recognised and only recorded,
/// and only for the very export it was made from.
/// </summary>
public sealed record SavedRun(
    string RunId,
    bool IsRepeat = false,
    string? PreviousRunId = null,
    string? SourcePoint = null,
    long? SourceCount = null,
    string? Sha256 = null,
    string? StagingId = null,
    long? StagedCount = null,
    string? JobId = null,
    IReadOnlyList<string>? StaleJobIds = null);

/// <summary>The notes for a layer exist but cannot be read. The run stops: they are never treated as empty and never overwritten.</summary>
public sealed class CopyNotesUnreadableException : Exception
{
    public string Path { get; }
    public CopyNotesUnreadableException(string path, Exception? inner = null)
        : base($"This computer's notes for this copy cannot be read ({path}). Nothing was changed. Keep that file under another name, and start fresh only if you choose to.", inner) => Path = path;
}

/// <summary>Another window on this computer is copying the same layer.</summary>
public sealed class CopyAlreadyRunningException : Exception
{
    public CopyAlreadyRunningException() : base("This layer is already being copied in another window.") { }
}

/// <summary>The folder for this computer's copy notes cannot be written to. This is not "another window": the person needs to fix the folder.</summary>
public sealed class CopyNotesFolderException : Exception
{
    public string Folder { get; }
    public CopyNotesFolderException(string folder, Exception? inner = null)
        : base($"This computer's copy notes cannot be saved in {folder}. Nothing was changed. Check that the folder can be written to and has free space, then try again.", inner) => Folder = folder;
}

public interface ICopyRunMemory
{
    /// <summary>The saved run, or null when there is none. Throws <see cref="CopyNotesUnreadableException"/> when a file is there but cannot be read.</summary>
    SavedRun? Load(string key);
    void Save(string key, SavedRun run);
    void Clear(string key);
    /// <summary>Keeps an unreadable notes file under another name so a fresh start may go ahead. Returns the new path, or null when there was nothing.</summary>
    string? SetAside(string key);
    /// <summary>One holder per layer for the whole run, across windows. Null when another holder has it.</summary>
    IDisposable? TryLock(string key);
}

public sealed class InMemoryCopyRunMemory : ICopyRunMemory
{
    private readonly Dictionary<string, SavedRun> _d = new();
    private readonly HashSet<string> _locks = new();
    public SavedRun? Load(string key) => _d.TryGetValue(key, out var r) ? r : null;
    public void Save(string key, SavedRun run) => _d[key] = run;
    public void Clear(string key) => _d.Remove(key);
    public string? SetAside(string key) => _d.Remove(key) ? "(memory)" : null;
    public IDisposable? TryLock(string key)
    {
        lock (_locks) { if (!_locks.Add(key)) return null; }
        return new Release(() => { lock (_locks) _locks.Remove(key); });
    }
    private sealed class Release : IDisposable
    {
        private Action? _a; public Release(Action a) => _a = a;
        public void Dispose() { _a?.Invoke(); _a = null; }
    }
}

public static class CopyRunMemoryPath
{
    public static string Default() => For(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData));

    /// <summary>A folder next to the upload resume file. Each layer has its own small file in it.</summary>
    public static string For(string localAppData) => Path.Combine(localAppData, "GratisGIS", "ArcGISPro", "copyruns");
}

/// <summary>
/// One small JSON file per layer in the add-in's own folder, written to a temp file of its own, flushed to disk and renamed
/// into place. A file that exists but cannot be read stops the run. The per layer lock is a lock file held open with
/// no sharing, so a second ArcGIS Pro window gets "already being copied" and does nothing.
/// </summary>
public sealed class FileCopyRunMemory : ICopyRunMemory
{
    private sealed record Stored(string Key, SavedRun Run);
    private readonly string _dir;
    public FileCopyRunMemory(string dir) => _dir = dir;

    private string FileFor(string key) => Path.Combine(_dir, Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(key)))[..32].ToLowerInvariant() + ".json");

    public SavedRun? Load(string key)
    {
        var path = FileFor(key);
        if (!File.Exists(path)) return null;
        try
        {
            var s = JsonSerializer.Deserialize<Stored>(File.ReadAllText(path));
            if (s?.Run is null || string.IsNullOrEmpty(s.Run.RunId) || s.Key != key) throw new JsonException("The notes do not hold a run for this layer.");
            return s.Run;
        }
        catch (Exception ex) when (ex is JsonException or IOException or UnauthorizedAccessException or NotSupportedException)
        {
            throw new CopyNotesUnreadableException(path, ex);
        }
    }

    public void Save(string key, SavedRun run)
    {
        Load(key); // never writes over a file it could not read
        var path = FileFor(key);
        try { Directory.CreateDirectory(_dir); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { throw new CopyNotesFolderException(_dir, ex); }
        var tmp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            using (var fs = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough))
            {
                var bytes = JsonSerializer.SerializeToUtf8Bytes(new Stored(key, run));
                fs.Write(bytes, 0, bytes.Length);
                fs.Flush(true);
            }
            File.Move(tmp, path, overwrite: true);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { throw new CopyNotesFolderException(_dir, ex); }
        finally { try { if (File.Exists(tmp)) File.Delete(tmp); } catch (IOException) { } }
    }

    public void Clear(string key)
    {
        var path = FileFor(key);
        if (File.Exists(path)) File.Delete(path);
    }

    public string? SetAside(string key)
    {
        var path = FileFor(key);
        if (!File.Exists(path)) return null;
        var kept = path + ".unreadable-" + DateTime.UtcNow.ToString("yyyyMMddHHmmss") + "-" + Guid.NewGuid().ToString("N")[..6];
        File.Move(path, kept);
        return kept;
    }

    public IDisposable? TryLock(string key)
    {
        try { Directory.CreateDirectory(_dir); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { throw new CopyNotesFolderException(_dir, ex); }
        var path = FileFor(key) + ".lock";
        try
        {
            return new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None, 1, FileOptions.DeleteOnClose);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Another window holding the lock is the one case that means "busy". If the folder will not even take a
            // new file, it is the folder.
            var probe = Path.Combine(_dir, ".probe-" + Guid.NewGuid().ToString("N"));
            try { using (new FileStream(probe, FileMode.CreateNew, FileAccess.Write, FileShare.None, 1, FileOptions.DeleteOnClose)) { } }
            catch (Exception pex) when (pex is IOException or UnauthorizedAccessException) { throw new CopyNotesFolderException(_dir, ex); }
            return null;
        }
    }
}
