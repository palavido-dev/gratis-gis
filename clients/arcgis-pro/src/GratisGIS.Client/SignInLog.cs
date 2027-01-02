// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text;

namespace GratisGIS.Client.Auth;

/// <summary>
/// A small text file of sign-in steps, so a report like "it was stuck" can say what happened.
/// One line per step with the time. It is given only what OAuthClient hands it, which has no token,
/// code or state value in it. The file is trimmed to its newest lines so it never grows.
/// </summary>
public sealed class SignInLog
{
    public const int MaxBytes = 64 * 1024;
    private readonly string _path;
    private readonly Func<DateTimeOffset> _now;
    private readonly object _lock = new();

    public SignInLog(string path, Func<DateTimeOffset>? now = null) { _path = path; _now = now ?? (() => DateTimeOffset.UtcNow); }

    public string Path => _path;

    public void Write(string line)
    {
        // One line only, so the file stays easy to read and to trim.
        var text = line.Replace('\r', ' ').Replace('\n', ' ');
        try
        {
            lock (_lock)
            {
                Directory.CreateDirectory(System.IO.Path.GetDirectoryName(_path)!);
                if (File.Exists(_path) && new FileInfo(_path).Length > MaxBytes) Trim();
                File.AppendAllText(_path, $"{_now():yyyy-MM-dd HH:mm:ss}Z {text}{Environment.NewLine}", Encoding.UTF8);
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { /* a log must never break a sign-in */ }
    }

    private void Trim()
    {
        var lines = File.ReadAllLines(_path, Encoding.UTF8);
        File.WriteAllLines(_path, lines.Skip(lines.Length / 2), Encoding.UTF8);
    }
}
