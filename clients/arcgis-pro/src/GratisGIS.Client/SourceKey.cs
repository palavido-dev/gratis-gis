// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client;

/// <summary>
/// A plain-text name for "where this layer's data comes from", so a layer that was published once is
/// recognised the next time. The text goes to the portal over HTTPS, which turns it into a keyed
/// fingerprint (HMAC under a key only the server has) and keeps only that. It never appears in a tag,
/// in search or in any answer.
/// </summary>
public static class SourceKey
{
    /// <summary>
    /// The identity of an SDE feature class or a file geodatabase feature class on a network share, from how Pro
    /// stores it (the layer's <c>WorkspaceConnectionString</c>, its dataset name and the workspace type), or null
    /// when the source cannot be named so that everyone gets the same answer: shapefiles, web services, a file
    /// geodatabase on a local drive (<c>C:\</c> is a different folder on every computer), a non-default version
    /// (it shows different data), anything unreadable. Null means the layer is treated as new, as before.
    /// User names, passwords and the connection file's path are left out, so different people's connection
    /// files to the same database give the same identity.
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
            if (!path.TrimStart().StartsWith(@"\\", StringComparison.Ordinal)) return null; // only a network path is one place for everyone
            return $"filegdb|{NormalizePath(path)}|{fc}";
        }
        if (factory is "sde" or "enterprise" or "enterprise geodatabase")
        {
            if (kv.TryGetValue("VERSION", out var version) && !string.IsNullOrWhiteSpace(version)
                && !version.Trim().EndsWith(".DEFAULT", StringComparison.OrdinalIgnoreCase)) return null;
            kv.TryGetValue("SERVER", out var server);
            kv.TryGetValue("INSTANCE", out var instance);
            kv.TryGetValue("DATABASE", out var database);
            // An enterprise source needs at least a place to connect to.
            if (string.IsNullOrWhiteSpace(server) && string.IsNullOrWhiteSpace(instance)) return null;
            return $"sde|{Clean(server)}|{Clean(instance)}|{Clean(database)}|{fc}";
        }
        return null;
    }

    /// <summary>
    /// True only when the source is a file on this computer, which no one else could name the same way: a shapefile, a mobile geodatabase,
    /// or a file geodatabase that is not on a network path. A named SDE version, an SDE connection with no server, a service or any other
    /// source is not local: it is just not looked up, and says so.
    /// </summary>
    public static bool IsLocal(string? workspaceFactory, string? connectionString)
    {
        var factory = (workspaceFactory ?? "").Trim().ToLowerInvariant();
        if (factory is "shapefile" or "sqlite" or "mobile" or "mobile geodatabase") return true;
        if (factory is "filegdb" or "file gdb" or "file geodatabase")
        {
            if (string.IsNullOrWhiteSpace(connectionString)) return false;
            return Parse(connectionString!).TryGetValue("DATABASE", out var path) && !string.IsNullOrWhiteSpace(path)
                && !path.TrimStart().StartsWith(@"\\", StringComparison.Ordinal);
        }
        return false;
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

/// <summary>A portal layer published from a source, as the portal's lookup describes it. Only layers the caller can see come back.</summary>
public sealed record SourceMatch(string Id, string Title, string Access, string? OwnerUsername, string? OwnerName, bool Mine, DateTimeOffset CopiedAt, int LayerCount)
{
    public string Owner => Mine ? "you" : OwnerName is { Length: > 0 } n ? n : OwnerUsername ?? "someone";

    /// <summary>The words that tell the person which copy this is and how old it is.</summary>
    public string Describe() => $"\"{Title}\", by {Owner}, copied from the database {CopiedAt.ToLocalTime():MMM d, yyyy}";

    public static SourceMatch FromJson(JsonElement e)
    {
        string? S(string n) => e.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        return new SourceMatch(
            S("id") ?? throw new FormatException("A match had no id."), S("title") ?? "", S("access") ?? "private",
            S("ownerUsername"), S("ownerName"),
            e.TryGetProperty("mine", out var m) && m.ValueKind == JsonValueKind.True,
            DateTimeOffset.TryParse(S("copiedAt"), out var d) ? d : DateTimeOffset.MinValue,
            e.TryGetProperty("layerCount", out var lc) && lc.TryGetInt32(out var n) ? n : 0);
    }

    /// <summary>
    /// The portal layers worth offering for reuse: single-layer items only (the add-in points a map at layer 0),
    /// the caller's own first, then the newest. Reuse is only ever the default for exactly one layer, and only
    /// when the person owns it; anything else is a choice they make.
    /// </summary>
    public static IReadOnlyList<SourceMatch> Offerable(IEnumerable<SourceMatch> found) =>
        found.Where(m => m.LayerCount == 1).OrderByDescending(m => m.Mine).ThenByDescending(m => m.CopiedAt).ToList();

    public static SourceMatch? DefaultChoice(IReadOnlyList<SourceMatch> offerable) =>
        offerable.Count == 1 && offerable[0].Mine ? offerable[0] : null;
}

/// <summary>Remember which source a layer came from, and find layers published from a source.</summary>
public sealed class SourceApi
{
    /// <summary>How long a lookup may take. A slow portal must not make the Publish buttons seem dead.</summary>
    public static readonly TimeSpan LookupLimit = TimeSpan.FromSeconds(10);

    private readonly PortalClient _c;
    public SourceApi(PortalClient c) => _c = c;

    /// <summary>
    /// For each source, the layers in this organization published from it that the signed-in person can see, in the
    /// order asked, in one call that gets one shared <see cref="LookupLimit"/>. A failure or timeout is no match for anyone.
    /// </summary>
    public async Task<IReadOnlyList<IReadOnlyList<SourceMatch>>> FindManyAsync(IReadOnlyList<string> identities, CancellationToken ct = default)
    {
        var none = identities.Select(_ => (IReadOnlyList<SourceMatch>)Array.Empty<SourceMatch>()).ToList();
        if (identities.Count == 0) return none;
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(LookupLimit);
        try
        {
            var all = new List<IReadOnlyList<SourceMatch>>();
            for (var i = 0; i < identities.Count; i += MaxPerCall)
            {
                var chunk = identities.Skip(i).Take(MaxPerCall).ToList();
                var r = await _c.JsonAsync(HttpMethod.Post, "/source-fingerprints/lookup", new { identities = chunk }, null, limit.Token).ConfigureAwait(false);
                if (!r.TryGetProperty("results", out var arr) || arr.ValueKind != JsonValueKind.Array || arr.GetArrayLength() != chunk.Count) return none;
                foreach (var one in arr.EnumerateArray())
                    all.Add(one.TryGetProperty("matches", out var m) && m.ValueKind == JsonValueKind.Array
                        ? SourceMatch.Offerable(m.EnumerateArray().Select(SourceMatch.FromJson))
                        : Array.Empty<SourceMatch>());
            }
            return all;
        }
        catch (PortalException) { return none; }
        catch (FormatException) { return none; }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return none; } // timed out
    }

    /// <summary>The portal answers about this many sources at once.</summary>
    public const int MaxPerCall = 100;

    /// <summary>
    /// Every layer published from this source that the person can see, or null when the portal could not be asked or did not answer
    /// as expected. Unlike <see cref="FindManyAsync"/>, a failure is never an empty list: the Move check must say "not looked up",
    /// not "no copies". Layers of any size count, not only single-layer items.
    /// </summary>
    public async Task<IReadOnlyList<SourceMatch>?> TryFindAllAsync(string identity, CancellationToken ct = default)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(LookupLimit);
        try
        {
            var r = await _c.JsonAsync(HttpMethod.Post, "/source-fingerprints/lookup", new { identities = new[] { identity } }, null, limit.Token).ConfigureAwait(false);
            if (!r.TryGetProperty("results", out var arr) || arr.ValueKind != JsonValueKind.Array || arr.GetArrayLength() != 1) return null;
            var one = arr[0];
            if (!one.TryGetProperty("matches", out var m) || m.ValueKind != JsonValueKind.Array) return null;
            return m.EnumerateArray().Select(SourceMatch.FromJson).OrderByDescending(x => x.CopiedAt).ToList();
        }
        catch (PortalException) { return null; }
        catch (FormatException) { return null; }
        catch (InvalidOperationException) { return null; } // an element that is not the shape we expect
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return null; } // timed out
    }

    public async Task<IReadOnlyList<SourceMatch>> FindAsync(string identity, CancellationToken ct = default) =>
        (await FindManyAsync(new[] { identity }, ct).ConfigureAwait(false))[0];

    /// <summary>Record where a layer came from, so the next map finds it. Best effort: no record only means no match later.</summary>
    public async Task TrySetAsync(string itemId, string identity, CancellationToken ct = default)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(LookupLimit);
        try { await _c.JsonAsync(HttpMethod.Put, $"/source-fingerprints/{itemId}", new { identity }, null, limit.Token).ConfigureAwait(false); }
        catch (Exception ex) when (ex is PortalException or OperationCanceledException && !ct.IsCancellationRequested) { }
    }
}
