// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client.Move;

/// <summary>A pick list on the portal, by its title and the codes it holds.</summary>
public sealed record PortalPickList(string ItemId, string Title, IReadOnlyList<string> Codes);

/// <summary>Reads the pick lists the signed-in person can see. Read only.</summary>
public sealed class PickListApi
{
    public const int PageSize = 200;
    /// <summary>Pages read for one name before giving up: a name that matches more than this is not compared.</summary>
    public const int MaxPages = 5;
    public static readonly TimeSpan LookupLimit = TimeSpan.FromSeconds(15);

    private readonly PortalClient _c;
    public PickListApi(PortalClient c) => _c = c;

    /// <summary>
    /// The pick lists whose title is this name (case ignored here; <see cref="PickListCompare"/> refuses a title that differs only in case), or null when the portal could not be asked or did not answer as expected
    /// (never an empty list for a failure: the check must say "not compared", not "no list there"). The portal's search is a partial
    /// match, so the matching titles are picked out here.
    /// </summary>
    public async Task<IReadOnlyList<PortalPickList>?> TryFindByNameAsync(string name, CancellationToken ct = default)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(LookupLimit);
        try
        {
            var found = new List<PortalPickList>();
            for (var page = 0; page < MaxPages; page++)
            {
                var q = new List<KeyValuePair<string, string>>
                {
                    new("type", "pick_list"), new("q", name), new("full", "1"),
                    new("limit", PageSize.ToString()), new("offset", (page * PageSize).ToString()),
                };
                var body = await _c.JsonAsync(HttpMethod.Get, "/items", null, q, limit.Token).ConfigureAwait(false);
                if (body.ValueKind != JsonValueKind.Array) return null;
                var count = 0;
                foreach (var row in body.EnumerateArray())
                {
                    count++;
                    var list = Parse(row);
                    if (list is null) return null; // a row that cannot be read is not a list that is not there
                    if (string.Equals(list.Title, name, StringComparison.OrdinalIgnoreCase)) found.Add(list);
                }
                if (count < PageSize) return found;
            }
            return null; // more rows than were read
        }
        catch (PortalException) { return null; }
        catch (FormatException) { return null; }
        catch (InvalidOperationException) { return null; }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return null; }
    }

    internal static PortalPickList? Parse(JsonElement row)
    {
        if (row.ValueKind != JsonValueKind.Object) return null;
        string? S(string n) => row.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        var id = S("id"); var title = S("title");
        if (id is null || title is null) return null;
        if (!row.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Object
            || !data.TryGetProperty("entries", out var entries) || entries.ValueKind != JsonValueKind.Array) return null;
        var codes = new List<string>();
        foreach (var e in entries.EnumerateArray())
        {
            if (e.ValueKind != JsonValueKind.Object || !e.TryGetProperty("code", out var c)) return null;
            codes.Add(c.ValueKind switch
            {
                JsonValueKind.String => c.GetString() ?? "",
                JsonValueKind.Number => c.GetRawText(),
                _ => throw new FormatException("A pick list code was not text or a number."),
            });
        }
        return new PortalPickList(id, title, codes);
    }
}

/// <summary>Compares a domain's codes with the portal's list of the same name. Pure.</summary>
public static class PickListCompare
{
    /// <summary>
    /// <c>Compared</c> is false when it cannot be said (the portal was not asked, or two lists have the same name, or one differs only in case). A list of the same name
    /// that the person cannot see cannot be found, so it reads as no list: the check says the new list is created, and the portal decides.
    /// </summary>
    /// <summary>The plain reason a list cannot be compared, or null when it can. Says which list, so the others are not blamed.</summary>
    public static string? WhyNot(string domainName, IReadOnlyList<PortalPickList>? found)
    {
        if (found is null) return $"The portal's pick lists named \"{domainName}\" could not be read.";
        if (found.Count > 1) return $"The portal has more than one pick list named \"{domainName}\".";
        if (found.Count == 1 && !string.Equals(found[0].Title, domainName, StringComparison.Ordinal)) return $"The portal has a pick list that differs from \"{domainName}\" only in capital letters.";
        return null;
    }

    public static (bool Compared, PortalListMatch? Match) Compare(string domainName, IReadOnlyList<string> sourceCodes, IReadOnlyList<PortalPickList>? found)
    {
        if (found is null) return (false, null);
        if (found.Count == 0) return (true, null);
        if (found.Count > 1) return (false, null);
        // A list whose name differs only in case would be a near twin: not the same list, and not safe to call new.
        if (!string.Equals(found[0].Title, domainName, StringComparison.Ordinal)) return (false, null);
        var p = found[0];
        var src = new HashSet<string>(sourceCodes, StringComparer.Ordinal);
        var there = new HashSet<string>(p.Codes, StringComparer.Ordinal);
        var onlySource = sourceCodes.Where(c => !there.Contains(c)).Distinct(StringComparer.Ordinal).ToList();
        var onlyPortal = p.Codes.Where(c => !src.Contains(c)).Distinct(StringComparer.Ordinal).ToList();
        return (true, new PortalListMatch(p.ItemId, p.Title, onlySource.Count == 0 && onlyPortal.Count == 0, onlySource, onlyPortal));
    }
}
