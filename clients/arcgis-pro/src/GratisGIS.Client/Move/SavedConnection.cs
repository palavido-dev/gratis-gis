// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client.Move;

/// <summary>
/// The file that keeps a layer's old SDE connection so the layer can be switched back, possibly days later. The connection text can hold the database
/// password, so it is never written readable: the caller gives a protector (on Windows, data protection for the current user), and the file holds only the
/// protected bytes as base64. A file that cannot be unprotected (another Windows account, another PC, damaged) reads as nothing, never as a guess.
/// </summary>
public static class SavedConnection
{
    public static string Build(string layerName, string layerUri, string connectionJson, string? definitionQuery, DateTimeOffset savedAt, Func<byte[], byte[]> protect)
    {
        if (string.IsNullOrWhiteSpace(connectionJson)) throw new ArgumentException("There is no connection to save.", nameof(connectionJson));
        var bytes = protect(System.Text.Encoding.UTF8.GetBytes(connectionJson));
        return JsonSerializer.Serialize(new { layer = layerName, layerUri, definitionQuery = definitionQuery ?? "", savedAt, protectedConnection = Convert.ToBase64String(bytes) });
    }

    /// <summary>The connection text, or null when the file is not readable here.</summary>
    public static string? Read(string fileText, Func<byte[], byte[]> unprotect)
    {
        try
        {
            using var doc = JsonDocument.Parse(fileText);
            if (!doc.RootElement.TryGetProperty("protectedConnection", out var p) || p.ValueKind != JsonValueKind.String) return null;
            var text = System.Text.Encoding.UTF8.GetString(unprotect(Convert.FromBase64String(p.GetString()!)));
            return string.IsNullOrWhiteSpace(text) ? null : text;
        }
        catch (Exception) { return null; }
    }
}
