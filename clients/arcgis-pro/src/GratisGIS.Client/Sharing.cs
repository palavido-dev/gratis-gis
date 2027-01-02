// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client;

/// <summary>One group an item is shared with, and the level it was given.</summary>
public sealed record GroupShare(string GroupId, string Permission, bool Expired = false);

/// <summary>
/// How an item is shared now. <see cref="GroupsKnown"/> is false when the portal did not send the list of groups, which it does
/// only to the owner and to organization admins. An unknown list is never shown as "shared with nobody".
/// </summary>
public sealed record ItemSharing(string Access, IReadOnlyList<GroupShare> Groups, bool GroupsKnown);

/// <summary>What has to change to get from the groups an item has now to the groups that were asked for.</summary>
public sealed record ShareChange(IReadOnlyList<string> Add, IReadOnlyList<string> Remove)
{
    public bool IsEmpty => Add.Count == 0 && Remove.Count == 0;

    /// <summary>
    /// Groups already shared keep the level they have. Only groups missing are added, and only a group that was SHOWN (had a tick box) and was
    /// unticked is removed. A group the person cannot see a box for, for example one they are not a member of, is never touched.
    /// </summary>
    public static ShareChange Plan(IEnumerable<GroupShare> current, IEnumerable<string> wanted, IEnumerable<string>? shown = null)
    {
        var have = current.Select(g => g.GroupId).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var want = wanted.ToHashSet(StringComparer.OrdinalIgnoreCase);
        var boxes = shown?.ToHashSet(StringComparer.OrdinalIgnoreCase) ?? new HashSet<string>(have, StringComparer.OrdinalIgnoreCase);
        return new ShareChange(want.Where(w => !have.Contains(w)).ToList(), have.Where(h => boxes.Contains(h) && !want.Contains(h)).ToList());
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
    private string? _me; private bool _meRead;
    public SharingApi(PortalClient c, string? myUserId = null) { _c = c; _me = myUserId; _meRead = myUserId is not null; }

    /// <summary>Who is signed in, read once. Null when it cannot be read, which makes every roster "unknown" and so nothing is re-sent.</summary>
    private async Task<string?> MeAsync(CancellationToken ct)
    {
        if (_meRead) return _me;
        _meRead = true;
        try { _me = (await new UsersApi(_c).MeAsync(ct).ConfigureAwait(false)).Id; } catch (PortalException) { _me = null; }
        return _me;
    }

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
                // A share with an end time in the past grants nothing, so it is not "has access".
                var expired = row.TryGetProperty("expiresAt", out var ex) && ex.ValueKind == JsonValueKind.String
                              && DateTimeOffset.TryParse(ex.GetString(), out var endsAt) && endsAt <= DateTimeOffset.UtcNow;
                if (type == "group" && id is not null) groups.Add(new GroupShare(id, perm, expired));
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
            try
            {
                // The portal replaces the level a group already has, so a share that exists is never sent again: that could lower it from edit to view.
                // When the portal does not show how the item is shared now, nothing is sent blindly either.
                var now = await GetAsync(itemId, await MeAsync(ct).ConfigureAwait(false), ct).ConfigureAwait(false);
                if (!now.GroupsKnown) { failed.Add(("Share with " + Name(g), "The portal does not show how this is shared now, so it was not changed.")); continue; }
                if (now.Groups.FirstOrDefault(x => string.Equals(x.GroupId, g, StringComparison.OrdinalIgnoreCase)) is { } had)
                {
                    if (had.Expired) failed.Add(("Share with " + Name(g), $"The share for {Name(g)} has expired, so the group cannot open it. Nothing was changed."));
                    else done.Add(Name(g) + " already had access, left as it was");
                    continue;
                }
                await new ItemsApi(_c).ShareWithGroupAsync(itemId, g, permission, ct).ConfigureAwait(false); done.Add("Shared with " + Name(g));
            }
            catch (PortalException ex) { failed.Add(("Share with " + Name(g), ex.Message)); }
        }
        foreach (var g in change.Remove)
        {
            try { await UnshareGroupAsync(itemId, g, ct).ConfigureAwait(false); done.Add("Stopped sharing with " + Name(g)); }
            catch (PortalException ex) { failed.Add(("Stop sharing with " + Name(g), ex.Message)); }
        }
        if (!string.Equals(currentAccess, newAccess, StringComparison.OrdinalIgnoreCase))
        {
            try { await new ItemsApi(_c).SetAccessAsync(itemId, newAccess, ct).ConfigureAwait(false); done.Add("Visibility is now " + VisibilityName(newAccess)); }
            catch (PortalException ex) { failed.Add(("Change who can see it", ex.Message)); }
        }
        return new ShareResult(done, failed);
    }

    public async Task UnshareGroupAsync(string itemId, string groupId, CancellationToken ct = default) =>
        await _c.JsonAsync(HttpMethod.Delete, $"/items/{Uri.EscapeDataString(itemId)}/share",
            new { principalType = "group", principalId = groupId }, null, ct).ConfigureAwait(false);

    private sealed record DepRow(string Id, string Title, string Type, string Access);

    /// <summary>
    /// What the portal lists as this map's direct dependencies, and the layer ids the map itself names. The portal leaves out what the
    /// asking person cannot open, so a layer the map names that is not listed is one this person cannot see.
    /// </summary>
    private async Task<(List<DepRow> Deps, List<string> Named)> MapLayersAsync(string itemId, CancellationToken ct)
    {
        var item = await _c.JsonAsync(HttpMethod.Get, $"/items/{Uri.EscapeDataString(itemId)}", null, null, ct).ConfigureAwait(false);
        var named = new List<string>();
        if (item.ValueKind == JsonValueKind.Object && item.TryGetProperty("data", out var data) && data.ValueKind == JsonValueKind.Object
            && data.TryGetProperty("layers", out var layers) && layers.ValueKind == JsonValueKind.Array)
            foreach (var l in layers.EnumerateArray())
                if (l.TryGetProperty("source", out var src) && src.ValueKind == JsonValueKind.Object
                    && src.TryGetProperty("itemId", out var id) && id.ValueKind == JsonValueKind.String && id.GetString() is { } sid && !named.Contains(sid, StringComparer.OrdinalIgnoreCase))
                    named.Add(sid);
        var deps = await _c.JsonAsync(HttpMethod.Get, $"/items/{Uri.EscapeDataString(itemId)}/dependencies", null, null, ct).ConfigureAwait(false);
        var rows = new List<DepRow>();
        if (deps.ValueKind == JsonValueKind.Array)
            foreach (var d in deps.EnumerateArray())
            {
                string? S(string n) => d.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
                if (S("id") is { } did) rows.Add(new DepRow(did, S("title") ?? "", S("type") ?? "", S("access") ?? "private"));
            }
        return (rows, named);
    }

    private const string CannotSee = "a layer you cannot open yourself";

    /// <summary>
    /// The items this map draws on that the group cannot open. An item the portal did not answer for counts as unreadable, and so does a layer the map
    /// names that this person cannot see: a check that cannot be done never says "fine".
    /// </summary>
    public async Task<IReadOnlyList<UnreadableLayer>> UnreadableByGroupAsync(string itemId, string groupId, CancellationToken ct = default)
    {
        var (rows, named) = await MapLayersAsync(itemId, ct).ConfigureAwait(false);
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
                var ok = res.ValueKind == JsonValueKind.Object && res.TryGetProperty(r.Id, out var per) && per.ValueKind == JsonValueKind.Object
                         && per.TryGetProperty("group:" + groupId, out var yes) && yes.ValueKind == JsonValueKind.True;
                if (!ok) unreadable.Add(new UnreadableLayer(r.Id, r.Title.Length > 0 ? r.Title : r.Id, r.Type));
            }
        }
        foreach (var n in named)
            if (!rows.Any(r => string.Equals(r.Id, n, StringComparison.OrdinalIgnoreCase))) unreadable.Add(new UnreadableLayer(n, CannotSee, ""));
        return unreadable;
    }

    /// <summary>
    /// The items this map draws on that the whole organization ("org") or anyone ("public") could not open, judged by each layer's own setting.
    /// A layer shared only with groups or people does not count as open to the whole organization.
    /// </summary>
    public async Task<IReadOnlyList<UnreadableLayer>> UnreadableForAccessAsync(string itemId, string access, CancellationToken ct = default)
    {
        if (!string.Equals(access, "org", StringComparison.OrdinalIgnoreCase) && !string.Equals(access, "public", StringComparison.OrdinalIgnoreCase)) return Array.Empty<UnreadableLayer>();
        var needPublic = string.Equals(access, "public", StringComparison.OrdinalIgnoreCase);
        var (rows, named) = await MapLayersAsync(itemId, ct).ConfigureAwait(false);
        var bad = rows.Where(r => needPublic ? r.Access != "public" : r.Access != "org" && r.Access != "public")
            .Select(r => new UnreadableLayer(r.Id, r.Title.Length > 0 ? r.Title : r.Id, r.Type)).ToList();
        foreach (var n in named)
            if (!rows.Any(r => string.Equals(r.Id, n, StringComparison.OrdinalIgnoreCase))) bad.Add(new UnreadableLayer(n, CannotSee, ""));
        return bad;
    }

    /// <summary>The words shown when a map's layers cannot be opened by everyone it is being opened to.</summary>
    public static string UnreadableAccessNote(string access, IReadOnlyList<UnreadableLayer> layers) =>
        layers.Count == 0 ? "" :
        $"{(layers.Count == 1 ? "One layer stays" : "Some layers stay")} closed to {(string.Equals(access, "public", StringComparison.OrdinalIgnoreCase) ? "everyone on the internet" : "your organization")}, "
        + $"so people there would see the map without {(layers.Count == 1 ? "it" : "them")}: " + TitleList(layers) + ".";

    private static string TitleList(IReadOnlyList<UnreadableLayer> layers) =>
        string.Join(", ", layers.Take(5).Select(l => l.Title)) + (layers.Count > 5 ? $" and {layers.Count - 5} more" : "");

    /// <summary>The words shown when a map's layers cannot be opened by the group that is getting the map.</summary>
    public static string UnreadableNote(string groupName, IReadOnlyList<UnreadableLayer> layers) =>
        layers.Count == 0 ? "" :
        $"People in {groupName} cannot open {(layers.Count == 1 ? "this layer" : "these layers")} the map uses, so they would see the map without {(layers.Count == 1 ? "it" : "them")}: "
        + TitleList(layers) + ".";

    /// <summary>
    /// Which of these items (layers already on the portal) the group could not open. Asked BEFORE a map is published, so the person decides first.
    /// An item the portal did not answer for counts as closed.
    /// </summary>
    public async Task<IReadOnlyList<UnreadableLayer>> ClosedToGroupAsync(IReadOnlyList<(string Id, string Title)> layers, string groupId, CancellationToken ct = default)
    {
        var closed = new List<UnreadableLayer>();
        foreach (var chunk in layers.Chunk(40))
        {
            var res = await _c.JsonAsync(HttpMethod.Get, "/items/principal-access", null, new[]
            {
                new KeyValuePair<string, string>("ids", string.Join(",", chunk.Select(l => l.Id))),
                new KeyValuePair<string, string>("principals", "group:" + groupId),
            }, ct).ConfigureAwait(false);
            foreach (var l in chunk)
            {
                var ok = res.ValueKind == JsonValueKind.Object && res.TryGetProperty(l.Id, out var per) && per.ValueKind == JsonValueKind.Object
                         && per.TryGetProperty("group:" + groupId, out var yes) && yes.ValueKind == JsonValueKind.True;
                if (!ok) closed.Add(new UnreadableLayer(l.Id, l.Title, "data_layer"));
            }
        }
        return closed;
    }

    /// <summary>The portal sharing page's own words for who can see an item.</summary>
    public static string VisibilityName(string access) => access.ToLowerInvariant() switch { "private" => "Private", "org" or "organization" => "Your organization", "public" => "Public", var a => a };

    /// <summary>The same question in three parts for the ask window: a heading, one line, and what a No does behind a Details link. The default answer is No.</summary>
    public static (string Heading, string Line, string Details, string Yes, string No) ExistingLayerAsk(string groupName, IReadOnlyList<UnreadableLayer> layers)
    {
        var one = layers.Count == 1;
        var names = string.Join(", ", layers.Take(5).Select(l => l.Title)) + (layers.Count > 5 ? $" and {layers.Count - 5} more" : "");
        return ($"Share {(one ? "this layer" : $"{layers.Count} layers")} with {groupName}?",
            $"People in {groupName} can't open {(one ? "it" : "them")} yet: {names}.",
            $"If you don't share, {(one ? "it stays" : "they stay")} as {(one ? "it is" : "they are")} and the group sees the map without {(one ? "it" : "them")}.",
            one ? "Share layer" : "Share layers", "Don't share");
    }

    /// <summary>The question asked for each group before layers that are already on the portal are opened to it. The default answer is No.</summary>
    public static string ExistingLayerQuestion(string groupName, IReadOnlyList<UnreadableLayer> layers)
    {
        var one = layers.Count == 1;
        return $"People in {groupName} cannot open {(one ? "this layer" : "these layers")} that {(one ? "is" : "are")} already on the portal: "
            + string.Join(", ", layers.Take(5).Select(l => l.Title)) + (layers.Count > 5 ? $" and {layers.Count - 5} more" : "")
            + $".\n\nShare {(one ? "it" : "them")} with {groupName}? If you say No, {(one ? "it stays" : "they stay")} as {(one ? "it is" : "they are")} and the group sees the map without {(one ? "it" : "them")}.";
    }

    /// <summary>
    /// Shares a just-published item with the groups the person ticked. For a map, a layer the group cannot open is shared only when it was created in
    /// this same publish (<paramref name="newLayerIds"/>), or when the person said yes for that group (<paramref name="shareExistingFor"/>).
    /// A layer that was already on the portal is never opened up otherwise: it is named in a line instead. Never throws for a refusal: the publish has
    /// happened, so what did not work comes back as lines to show.
    /// </summary>
    public async Task<IReadOnlyList<string>> ShareNewAsync(string itemId, bool isMap, IReadOnlyCollection<string> groupIds,
        IReadOnlyDictionary<string, string> groupNames, CancellationToken ct = default, string access = "private",
        IReadOnlyCollection<string>? newLayerIds = null, IReadOnlyCollection<string>? shareExistingFor = null)
    {
        var lines = new List<string>();
        if (isMap) lines.AddRange(await AccessLinesAsync(itemId, access, ct).ConfigureAwait(false));
        if (groupIds.Count == 0) return lines;
        string Name(string id) => groupNames.TryGetValue(id, out var n) ? n : "a group";
        var fresh = new HashSet<string>(newLayerIds ?? Array.Empty<string>(), StringComparer.OrdinalIgnoreCase);
        var yes = new HashSet<string>(shareExistingFor ?? Array.Empty<string>(), StringComparer.OrdinalIgnoreCase);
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
                var left = new List<UnreadableLayer>();
                var refused = new List<UnreadableLayer>();
                foreach (var layer in missing)
                {
                    if (!fresh.Contains(layer.Id) && !yes.Contains(gid)) { left.Add(layer); continue; }
                    var r = await ApplyAsync(layer.Id, "", "", new ShareChange(new[] { gid }, Array.Empty<string>()), groupNames, "view", ct).ConfigureAwait(false);
                    if (r.AllDone) lines.Add($"Shared {layer.Title} with {Name(gid)}");
                    else refused.Add(layer);
                }
                if (left.Count > 0) lines.Add("Left as they were, as you chose: " + UnreadableNote(Name(gid), left));
                if (refused.Count > 0) lines.Add("Not done: " + UnreadableNote(Name(gid), refused));
            }
            catch (PortalException ex) { lines.Add($"Not done: could not check the layers for {Name(gid)}: {ex.Message}"); }
        }
        return lines;
    }

    /// <summary>Lines for a map opened to the whole organization or the public: layers that would not open. A check that fails says so.</summary>
    public async Task<IReadOnlyList<string>> AccessLinesAsync(string mapId, string access, CancellationToken ct = default)
    {
        if (!string.Equals(access, "org", StringComparison.OrdinalIgnoreCase) && !string.Equals(access, "public", StringComparison.OrdinalIgnoreCase)) return Array.Empty<string>();
        try
        {
            var bad = await UnreadableForAccessAsync(mapId, access, ct).ConfigureAwait(false);
            return bad.Count == 0 ? Array.Empty<string>() : new[] { "Not done: " + UnreadableAccessNote(access, bad) };
        }
        catch (PortalException ex) { return new[] { $"Not done: could not check the layers of the map: {ex.Message}" }; }
    }
}
