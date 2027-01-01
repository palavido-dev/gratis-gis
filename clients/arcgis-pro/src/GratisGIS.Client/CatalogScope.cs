// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client;

/// <summary>Where the catalog looks: everything the person can see, only their own items, what was shared with them, or one group's items.</summary>
public enum ScopeKind { Everything, Mine, SharedWithMe, Group }

public sealed record CatalogScope(ScopeKind Kind, string? GroupId = null, string Label = "")
{
    public static readonly CatalogScope Everything = new(ScopeKind.Everything, null, "Everything I can see");
    public static readonly CatalogScope Mine = new(ScopeKind.Mine, null, "Only mine");
    public static readonly CatalogScope SharedWithMe = new(ScopeKind.SharedWithMe, null, "Shared with me");
    public static CatalogScope Group(string id, string title) => new(ScopeKind.Group, id, title);
    public override string ToString() => Label;
}

/// <summary>Which kinds of item the catalog lists. Only layers and maps are listed, because nothing else can be used from Pro.</summary>
public enum TypeFilter { LayersAndMaps, Layers, Maps }

public sealed record TypeChoice(TypeFilter Filter, string Label)
{
    public override string ToString() => Label;
    public static readonly IReadOnlyList<TypeChoice> All = new[]
    {
        new TypeChoice(TypeFilter.LayersAndMaps, "Layers and maps"),
        new TypeChoice(TypeFilter.Layers, "Layers"),
        new TypeChoice(TypeFilter.Maps, "Maps"),
    };

    /// <summary>The portal's own names for the types.</summary>
    public static string[] Types(TypeFilter f) => f switch
    {
        TypeFilter.Layers => new[] { "data_layer" },
        TypeFilter.Maps => new[] { "map" },
        _ => new[] { "data_layer", "map" },
    };
}

/// <summary>The one place that turns the person's choices into a portal call, so it is tested without Pro.</summary>
public static class CatalogSearch
{
    public static async Task<ItemPage> RunAsync(PortalClient client, CatalogScope scope, TypeFilter type, string? query, string? cursor, Func<CancellationToken, Task<string>> myId, CancellationToken ct)
    {
        var items = new ItemsApi(client);
        var types = TypeChoice.Types(type);
        switch (scope.Kind)
        {
            case ScopeKind.SharedWithMe:
                // One list of at most 200 from the portal: no next page.
                return new ItemPage(await items.SharedWithMeAsync(query, types, ct).ConfigureAwait(false), null);
            case ScopeKind.Group:
                if (string.IsNullOrEmpty(scope.GroupId)) throw new ArgumentException("A group needs its id.", nameof(scope));
                return await items.ListAsync(query, types, null, null, 50, cursor, ct, scope.GroupId).ConfigureAwait(false);
            case ScopeKind.Mine:
                return await items.ListAsync(query, types, await myId(ct).ConfigureAwait(false), null, 50, cursor, ct).ConfigureAwait(false);
            default:
                return await items.ListAsync(query, types, null, null, 50, cursor, ct).ConfigureAwait(false);
        }
    }
}
