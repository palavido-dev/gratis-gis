// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Security.Cryptography;
using System.Text;

namespace GratisGIS.Client;

/// <summary>
/// A stable name for "where this layer's data comes from", so a layer that was published once is
/// recognised the next time. The name is a tag on the portal item: <c>gg-src:</c> plus 32 hex digits
/// of a SHA-256 over the portal host and the normalized source. The portal never sees the server
/// name or the path. The tag is salted with the portal's own address, not secret: it keeps two
/// portals' tags apart and hides the raw text, nothing more.
/// </summary>
public static class SourceKey
{
    public const string Prefix = "gg-src:";

    /// <summary>
    /// The identity of an SDE feature class or file geodatabase feature class from how Pro stores it
    /// (the layer's <c>WorkspaceConnectionString</c>, its dataset name and the workspace type), or null
    /// when the source is not one we can name reliably (shapefiles, web services, anything unreadable).
    /// A null answer means the layer is simply treated as new, as before. User names, passwords,
    /// versions and the connection file's path are left out, so different people's connection files
    /// to the same database give the same identity.
    /// </summary>
    public static string? Identity(string? workspaceFactory, string? connectionString, string? dataset)
    {
        if (string.IsNullOrWhiteSpace(connectionString) || string.IsNullOrWhiteSpace(dataset)) return null;
        var kv = Parse(connectionString!);
        var fc = dataset!.Trim().ToLowerInvariant();
        var factory = (workspaceFactory ?? "").Trim().ToLowerInvariant();

        if (factory is "filegdb" or "file gdb" or "file geodatabase")
        {
            if (!kv.TryGetValue("DATABASE", out var path) || string.IsNullOrWhiteSpace(path)) return null;
            return $"filegdb|{NormalizePath(path)}|{fc}";
        }
        if (factory is "sde" or "enterprise" or "enterprise geodatabase")
        {
            kv.TryGetValue("SERVER", out var server);
            kv.TryGetValue("INSTANCE", out var instance);
            kv.TryGetValue("DATABASE", out var database);
            // An enterprise source needs at least a place to connect to and a database or instance.
            if (string.IsNullOrWhiteSpace(server) && string.IsNullOrWhiteSpace(instance)) return null;
            return $"sde|{Clean(server)}|{Clean(instance)}|{Clean(database)}|{fc}";
        }
        return null;
    }

    /// <summary>The tag for an identity on one portal.</summary>
    public static string For(string portalUrl, string identity)
    {
        var host = new Uri(portalUrl).Authority.ToLowerInvariant();
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(host + "\n" + identity));
        return Prefix + Convert.ToHexString(hash, 0, 16).ToLowerInvariant();
    }

    private static string Clean(string? s) => (s ?? "").Trim().ToLowerInvariant();

    private static string NormalizePath(string p) => p.Trim().Replace('/', '\\').TrimEnd('\\').ToLowerInvariant();

    private static Dictionary<string, string> Parse(string conn)
    {
        var d = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var part in conn.Split(';', StringSplitOptions.RemoveEmptyEntries))
        {
            var i = part.IndexOf('=');
            if (i > 0) d[part[..i].Trim()] = part[(i + 1)..].Trim();
        }
        return d;
    }
}
