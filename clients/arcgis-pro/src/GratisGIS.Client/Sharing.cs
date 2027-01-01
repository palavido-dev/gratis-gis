// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client;

/// <summary>One group an item is shared with, and the level it was given.</summary>
public sealed record GroupShare(string GroupId, string Permission);

/// <summary>
/// How an item is shared now. <see cref="GroupsKnown"/> is false when the portal did not send the list of groups, which it does
/// only to the owner and to organization admins. An unknown list is never shown as "shared with nobody".
/// </summary>
public sealed record ItemSharing(string Access, IReadOnlyList<GroupShare> Groups, bool GroupsKnown);

/// <summary>What has to change to get from the groups an item has now to the groups that were asked for.</summary>
public sealed record ShareChange(IReadOnlyList<string> Add, IReadOnlyList<string> Remove)
{
    public bool IsEmpty => Add.Count == 0 && Remove.Count == 0;

    /// <summary>Groups already shared keep the level they have. Only groups missing are added, only groups unticked are removed.</summary>
    public static ShareChange Plan(IEnumerable<GroupShare> current, IEnumerable<string> wanted)
    {
        var have = current.Select(g => g.GroupId).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var want = wanted.ToHashSet(StringComparer.OrdinalIgnoreCase);
        return new ShareChange(want.Where(w => !have.Contains(w)).ToList(), have.Where(h => !want.Contains(h)).ToList());
    }
}

/// <summary>What happened when a sharing change was applied. Nothing is thrown for one failure, so the others still happen and all are told.</summary>
public sealed record ShareResult(IReadOnlyList<string> Done, IReadOnlyList<(string What, string Why)> Failed)
{
    public bool AllDone => Failed.Count == 0;
}

/// <summary>An item a map uses that a group cannot open, so the group would see the map without it.</summary>
public sealed record UnreadableLayer(string Id, string Title, string Type);

/// <summary>Reads and changes who an item is shared with. Nothing here touches the item's data.</summary>
public sealed class SharingApi
{
    private readonly PortalClient _c;
    public SharingApi(PortalClient c) => _c = c;

    public async Task<ItemSharing> GetAsync(string itemId, string? myUserId, CancellationToken ct = default)
    {
        var e = await _c.JsonAsync(HttpMethod.Get, $"/items/{Uri.EscapeDataString(itemId)}", null, null, ct).ConfigureAwait(false);
        return Parse(e, myUserId);
    }

    internal static ItemSharing Parse(JsonElement e, string? myUserId)
    {
        var access = e.TryGetProperty("access", out var a) && a.ValueKind == JsonValueKind.String ? a.GetString()! : "private";
        var owner = e.TryGetProperty("ownerId", out var o) && o.ValueKind == JsonValueKind.String ? o.GetString() : null;
        var groups = new List<GroupShare>();
        var listed = false;
        if (e.TryGetProperty("shares", out var s) && s.ValueKind == JsonValueKind.Array)
        {
            foreach (var row in s.EnumerateArray())
            {
                listed = true;
                var type = row.TryGetProperty("principalType", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString() : null;
                var id = row.TryGetProperty("principalId", out var p) && p.ValueKind == JsonValueKind.String ? p.GetString() : null;
                var perm = row.TryGetProperty("permission", out var pm) && pm.ValueKind == JsonValueKind.String ? pm.GetString()! : "view";
                if (type == "group" && id is not null) groups.Add(new GroupShare(id, perm));
            }
        }
        // An empty list from someone who is not the owner may just be the portal hiding it, so only the owner's empty list counts as "nobody".
        var known = listed || (myUserId is not null && string.Equals(owner, myUserId, StringComparison.OrdinalIgnoreCase));
        return new ItemSharing(access, groups, known);
    }

    /// <summary>
    /// Applies a change. Each step stands alone: a refusal is written down with the portal's words and the rest still run.
    /// Access is set last, so a failure there leaves the groups as asked.
    /// </summary>
    public async Task<ShareResult> ApplyAsync(string itemId, string currentAccess, string newAccess, ShareChange change,
        IReadOnlyDictionary<string, string> groupNames, string permission = "view", CancellationToken ct = default)
    {
        var done = new List<string>();
        var failed = new List<(string, string)>();
        string Name(string id) => groupNames.TryGetValue(id, out var n) ? n : "a group";
        foreach (var g in change.Add)
        {
            try { await new ItemsApi(_c).ShareWithGroupAsync(itemId, g, permission, ct).ConfigureAwait(false); done.Add("Shared with " + Name(g)); }
            catch (PortalException ex) { failed.Add(("Share with " + Name(g), ex.Message)); }
        }
        foreach (var g in change.Remove)
        {
            try { await UnshareGroupAsync(itemId, g, ct).ConfigureAwait(false); done.Add("Stopped sharing with " + Name(g)); }
            catch (PortalException ex) { failed.Add(("Stop sharing with " + Name(g), ex.Message)); }
        }
        if (!string.Equals(currentAccess, newAccess, StringComparison.OrdinalIgnoreCase))
        {
            try { await new ItemsApi(_c).SetAccessAsync(itemId, newAccess, ct).ConfigureAwait(false); done.Add("Who can see it is now " + newAccess); }
            catch (PortalException ex) { failed.Add(("Change who can see it", ex.Message)); }
        }
        return new ShareResult(done, failed);
    }

    public async Task UnshareGroupAsync(string itemId, string groupId, CancellationToken ct = default) =>
        await _c.JsonAsync(HttpMethod.Delete, $"/items/{Uri.EscapeDataString(itemId)}/share",
            new { principalType = "group", principalId = groupId }, null, ct).ConfigureAwait(false);

    /// <summary>
    /// The items this one draws on (a map's layers) that the group cannot open. An item the portal did not answer for counts as unreadable:
    /// a check that cannot be done never says "fine". Only the items the portal names as direct dependencies are looked at.
    /// </summary>
    public async Task<IReadOnlyList<UnreadableLayer>> UnreadableByGroupAsync(string itemId, string groupId, CancellationToken ct = default)
    {
        var deps = await _c.JsonAsync(HttpMethod.Get, $"/items/{Uri.EscapeDataString(itemId)}/dependencies", null, null, ct).ConfigureAwait(false);
        if (deps.ValueKind != JsonValueKind.Array) return Array.Empty<UnreadableLayer>();
        var rows = deps.EnumerateArray().Select(d => (
            Id: d.TryGetProperty("id", out var i) && i.ValueKind == JsonValueKind.String ? i.GetString() : null,
            Title: d.TryGetProperty("title", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString()! : "",
            Type: d.TryGetProperty("type", out var ty) && ty.ValueKind == JsonValueKind.String ? ty.GetString()! : "")).Where(r => r.Id is not null).ToList();
        var unreadable = new List<UnreadableLayer>();
        foreach (var chunk in rows.Chunk(40))
        {
            var ids = string.Join(",", chunk.Select(r => r.Id));
            var res = await _c.JsonAsync(HttpMethod.Get, "/items/principal-access", null, new[]
            {
                new KeyValuePair<string, string>("ids", ids),
                new KeyValuePair<string, string>("principals", "group:" + groupId),
            }, ct).ConfigureAwait(false);
            foreach (var r in chunk)
            {
                var ok = res.ValueKind == JsonValueKind.Object && res.TryGetProperty(r.Id!, out var per) && per.ValueKind == JsonValueKind.Object
                         && per.TryGetProperty("group:" + groupId, out var yes) && yes.ValueKind == JsonValueKind.True;
                if (!ok) unreadable.Add(new UnreadableLayer(r.Id!, r.Title.Length > 0 ? r.Title : r.Id!, r.Type));
            }
        }
        return unreadable;
    }

    /// <summary>The words shown when a map's layers cannot be opened by the group that is getting the map.</summary>
    public static string UnreadableNote(string groupName, IReadOnlyList<UnreadableLayer> layers) =>
        layers.Count == 0 ? "" :
        $"People in {groupName} cannot open {(layers.Count == 1 ? "this layer" : "these layers")} the map uses, so they would see the map without {(layers.Count == 1 ? "it" : "them")}: "
        + string.Join(", ", layers.Take(5).Select(l => l.Title)) + (layers.Count > 5 ? $" and {layers.Count - 5} more" : "") + ".";

    /// <summary>
    /// Shares a just-published item with the groups the person ticked. For a map the layers it uses are shared too, since a group that
    /// cannot open them sees an empty map. Never throws for a refusal: the publish has happened, so what did not work comes back as lines to show.
    /// </summary>
    public async Task<IReadOnlyList<string>> ShareNewAsync(string itemId, bool isMap, IReadOnlyCollection<string> groupIds,
        IReadOnlyDictionary<string, string> groupNames, CancellationToken ct = default)
    {
        var lines = new List<string>();
        if (groupIds.Count == 0) return lines;
        string Name(string id) => groupNames.TryGetValue(id, out var n) ? n : "a group";
        var main = await ApplyAsync(itemId, "", "", new ShareChange(groupIds.ToList(), Array.Empty<string>()), groupNames, "view", ct).ConfigureAwait(false);
        lines.AddRange(main.Done);
        lines.AddRange(main.Failed.Select(f => $"Not done: {f.What}: {f.Why}"));
        if (!isMap) return lines;
        foreach (var gid in groupIds)
        {
            if (main.Failed.Any(f => f.What == "Share with " + Name(gid))) continue;
            try
            {
                var missing = await UnreadableByGroupAsync(itemId, gid, ct).ConfigureAwait(false);
                var still = new List<UnreadableLayer>();
                foreach (var layer in missing)
                {
                    var r = await ApplyAsync(layer.Id, "", "", new ShareChange(new[] { gid }, Array.Empty<string>()), groupNames, "view", ct).ConfigureAwait(false);
                    if (r.AllDone) lines.Add($"Shared {layer.Title} with {Name(gid)}");
                    else still.Add(layer);
                }
                if (still.Count > 0) lines.Add("Not done: " + UnreadableNote(Name(gid), still));
            }
            catch (PortalException ex) { lines.Add($"Not done: could not check the layers for {Name(gid)}: {ex.Message}"); }
        }
        return lines;
    }
}
