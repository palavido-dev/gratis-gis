// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client.Move;

/// <summary>
/// What a copy run knows about itself, kept on this computer so a crash does not lose it. The run id is saved
/// before the first request that uses it. The staged file and the job are saved as soon as they exist, so a copy
/// that already finished is recognised and only recorded.
/// </summary>
public sealed record SavedRun(string RunId, bool IsRepeat = false, string? PreviousRunId = null, string? StagingId = null, long? StagedCount = null, string? JobId = null);

public interface ICopyRunMemory
{
    SavedRun? Load(string key);
    void Save(string key, SavedRun run);
    void Clear(string key);
}

public sealed class InMemoryCopyRunMemory : ICopyRunMemory
{
    private readonly Dictionary<string, SavedRun> _d = new();
    public SavedRun? Load(string key) => _d.TryGetValue(key, out var r) ? r : null;
    public void Save(string key, SavedRun run) => _d[key] = run;
    public void Clear(string key) => _d.Remove(key);
}

public static class CopyRunMemoryPath
{
    public static string Default() => For(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData));

    /// <summary>Next to the upload resume file.</summary>
    public static string For(string localAppData) => Path.Combine(localAppData, "GratisGIS", "ArcGISPro", "copyruns.json");
}

/// <summary>A small JSON file in the add-in's own folder. A damaged file is treated as empty. A save that fails is reported, because a run that cannot be remembered must not begin.</summary>
public sealed class FileCopyRunMemory : ICopyRunMemory
{
    private readonly string _path;
    private readonly object _gate = new();
    public FileCopyRunMemory(string path) => _path = path;

    private Dictionary<string, SavedRun> Read()
    {
        try { return File.Exists(_path) ? JsonSerializer.Deserialize<Dictionary<string, SavedRun>>(File.ReadAllText(_path)) ?? new() : new(); }
        catch (Exception ex) when (ex is JsonException or IOException or UnauthorizedAccessException) { return new(); }
    }

    private void Write(Dictionary<string, SavedRun> d)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(_path)!);
        var tmp = _path + ".tmp";
        File.WriteAllText(tmp, JsonSerializer.Serialize(d));
        File.Move(tmp, _path, overwrite: true);
    }

    public SavedRun? Load(string key) { lock (_gate) return Read().TryGetValue(key, out var r) ? r : null; }
    public void Save(string key, SavedRun run) { lock (_gate) { var d = Read(); d[key] = run; Write(d); } }
    public void Clear(string key) { lock (_gate) { var d = Read(); if (d.Remove(key)) Write(d); } }
}
