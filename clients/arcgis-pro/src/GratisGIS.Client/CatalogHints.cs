// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client;

/// <summary>The short line under the catalog buttons that says why "Add to map" is off, or nothing when it is on.</summary>
public static class CatalogHints
{
    public static string Add(bool signedIn, bool busy, bool hasSelection, bool selectionIsDataLayer)
    {
        if (!signedIn || busy) return "";
        if (!hasSelection) return "Select a layer to add it";
        return selectionIsDataLayer ? "" : "Only data layers can be added to a map";
    }

    /// <summary>The name of a catalog row for UI Automation and screen readers: the title, then the type.</summary>
    public static string RowName(string? title, string? typeName)
    {
        var t = string.IsNullOrWhiteSpace(title) ? "Untitled" : title.Trim();
        return string.IsNullOrWhiteSpace(typeName) ? t : $"{t}, {typeName.Trim()}";
    }
}
