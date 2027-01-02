// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client;

public sealed record UsedBy(string Id, string Type, string Title, string? Access = null, DateTimeOffset? UpdatedAt = null);

/// <summary>One kind of item in the list, such as the maps that use this item.</summary>
public sealed record UsageGroup(string Heading, IReadOnlyList<UsedBy> Items);

/// <summary>Data collections that follow a map. <see cref="Known"/> is false when the portal could not be asked (only editors of the map can).</summary>
public sealed record CollectionUse(bool Known, int Count, IReadOnlyList<string> Titles, string? Why);

/// <summary>What else uses an item: the maps and other items that draw on it, and the data collections that follow a map.</summary>
public sealed record UsageReport(IReadOnlyList<UsedBy> Items, CollectionUse Collections)
{
    /// <summary>
    /// The lines shown to the person. The portal lists only what this person may open, so "nothing" is always worded as "nothing you can see",
    /// never as "nothing uses it".
    /// </summary>
    public string Describe(string itemTitle, bool isMap)
    {
        var lines = new List<string>();
        if (Items.Count == 0) lines.Add($"No item you can open uses \"{itemTitle}\". Items you cannot open may still use it.");
        else
        {
            lines.Add($"\"{itemTitle}\" is used by {Items.Count} item{(Items.Count == 1 ? "" : "s")} you can open:");
            foreach (var g in Items.GroupBy(i => Label(i.Type)).OrderBy(g => g.Key))
                lines.Add($"  {g.Key}: {string.Join(", ", g.Take(8).Select(i => i.Title))}{(g.Count() > 8 ? $" and {g.Count() - 8} more" : "")}");
        }
        if (isMap)
        {
            if (!Collections.Known) lines.Add("Data collections that use this map could not be checked" + (Collections.Why is { Length: > 0 } w ? ": " + w : "."));
            else if (Collections.Count == 0) lines.Add("No data collection you can see follows this map.");
            else lines.Add($"{Collections.Count} data collection{(Collections.Count == 1 ? "" : "s")} follow{(Collections.Count == 1 ? "s" : "")} this map: {string.Join(", ", Collections.Titles)}{(Collections.Count > Collections.Titles.Count ? " and more" : "")}. Changes to its layers reach crews in the field.");
        }
        return string.Join("\n", lines);
    }

    /// <summary>One plain line on top of the window. Unknown never reads as none: a failed collection check leaves "Nothing uses this yet" out.</summary>
    public string Summary(bool isMap)
    {
        var parts = new List<string>();
        foreach (var g in Items.GroupBy(i => i.Type).OrderBy(g => Order(g.Key)).ThenBy(g => g.Key))
        {
            var n = g.Count();
            if (isMap && Collections.Known && g.Key == "data_collection") n = Math.Max(n, Collections.Count);
            parts.Add(Count(n, g.Key));
        }
        if (isMap && Collections.Known && Collections.Count > 0 && !Items.Any(i => i.Type == "data_collection")) parts.Add(Count(Collections.Count, "data_collection"));
        if (parts.Count == 0) return isMap && !Collections.Known ? "Nothing you can open uses this map." : "Nothing uses this yet";
        return "Used by " + (parts.Count == 1 ? parts[0] : string.Join(", ", parts.Take(parts.Count - 1)) + " and " + parts[^1]);
    }

    /// <summary>The items grouped by kind, maps first, data collections next.</summary>
    public IReadOnlyList<UsageGroup> Groups() => Items.GroupBy(i => i.Type).OrderBy(g => Order(g.Key)).ThenBy(g => g.Key)
        .Select(g => new UsageGroup(Label(g.Key), g.OrderBy(i => i.Title, StringComparer.CurrentCultureIgnoreCase).ToList())).ToList();

    /// <summary>The one highlighted line, or null. A collection check that failed is said, never dropped.</summary>
    public string? Warning(bool isMap)
    {
        if (!isMap) return null;
        if (!Collections.Known) return "Data collections that use this map could not be checked" + (Collections.Why is { Length: > 0 } w ? " (" + w + ")" : "") + ".";
        if (Collections.Count == 0) return null;
        var one = Collections.Count == 1;
        return $"{Collections.Count} data collection{(one ? "" : "s")} follow{(one ? "s" : "")} this map. Changes to its layers reach crews in the field.";
    }

    /// <summary>The portal's access word in plain words, the same as its sharing page.</summary>
    public static string AccessLabel(string? access) => access?.ToLowerInvariant() switch
    {
        null or "" => "", "public" => "Public", "org" or "organization" => "Your organization", "private" => "Private", "groups" or "group" => "Groups", var a => char.ToUpperInvariant(a[0]) + a.Substring(1),
    };

    public const string HiddenNote = "Items you can't open are not listed here.";

    private static int Order(string type) => type switch { "map" => 0, "data_collection" => 1, "dashboard" => 2, "app" => 3, _ => 9 };

    private static string Count(int n, string type)
    {
        var name = type switch { "map" => "map", "data_collection" => "data collection", "dashboard" => "dashboard", "app" => "app", "" => "other item", _ => type.Replace('_', ' ') };
        return $"{n} {name}{(n == 1 ? "" : "s")}";
    }

    private static string Label(string type) => type switch
    {
        "map" => "Maps", "data_collection" => "Data collections", "dashboard" => "Dashboards", "app" => "Apps", "" => "Other", _ => char.ToUpperInvariant(type[0]) + type.Substring(1).Replace('_', ' ') + "s",
    };
}

public sealed class UsageApi
{
    private readonly PortalClient _c;
    public UsageApi(PortalClient c) => _c = c;

    public async Task<UsageReport> GetAsync(string itemId, bool isMap, CancellationToken ct = default)
    {
        var id = Uri.EscapeDataString(itemId);
        var deps = await _c.JsonAsync(HttpMethod.Get, $"/items/{id}/dependents", null, null, ct).ConfigureAwait(false);
        var items = new List<UsedBy>();
        if (deps.ValueKind == JsonValueKind.Array)
            foreach (var d in deps.EnumerateArray())
            {
                string? S(string n) => d.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
                if (S("id") is { } did)
                    items.Add(new UsedBy(did, S("type") ?? "", S("title") ?? did, S("access"), DateTimeOffset.TryParse(S("updatedAt"), System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.None, out var u) ? u : null));
            }
        return new UsageReport(items, isMap ? await CollectionUseAsync(itemId, ct).ConfigureAwait(false) : new CollectionUse(true, 0, Array.Empty<string>(), null));
    }

    /// <summary>
    /// The data collections that follow a map. A refusal or any other failure gives Known = false with the portal's words: it is never read as "none".
    /// </summary>
    public async Task<CollectionUse> CollectionUseAsync(string mapId, CancellationToken ct = default)
    {
        try
        {
            var r = await _c.JsonAsync(HttpMethod.Get, $"/items/{Uri.EscapeDataString(mapId)}/collection-use", null, null, ct).ConfigureAwait(false);
            if (r.ValueKind != JsonValueKind.Object || !r.TryGetProperty("count", out var c) || c.ValueKind != JsonValueKind.Number)
                return new CollectionUse(false, 0, Array.Empty<string>(), "the portal's answer was not understood");
            var titles = new List<string>();
            if (r.TryGetProperty("collections", out var cs) && cs.ValueKind == JsonValueKind.Array)
                foreach (var x in cs.EnumerateArray())
                    if (x.TryGetProperty("title", out var t) && t.ValueKind == JsonValueKind.String) titles.Add(t.GetString()!);
            return new CollectionUse(true, c.GetInt32(), titles, null);
        }
        catch (PortalException ex) { return new CollectionUse(false, 0, Array.Empty<string>(), ex.Message); }
    }
}
