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

    /// <summary>
    /// What to tell the person when Pro could not read a layer it was given. Pro's own sign-in box appears for a layer shared with only the person, and when
    /// it is cancelled or refused Pro answers with a raw 401. That is shown as one plain sentence that says what to do. Anything else is left as it is.
    /// </summary>
    public static string? ExplainAddFailure(string? message, string? username)
    {
        if (string.IsNullOrWhiteSpace(message)) return null;
        var m = message;
        var denied = System.Text.RegularExpressions.Regex.IsMatch(m, @"(?<![0-9.])401(?![0-9])") || m.Contains("Unauthorized", StringComparison.OrdinalIgnoreCase)
            || m.Contains("Invalid token", StringComparison.OrdinalIgnoreCase) || m.Contains("token required", StringComparison.OrdinalIgnoreCase);
        if (!denied) return null;
        var who = string.IsNullOrWhiteSpace(username) ? "your user name" : $"your user name ({username.Trim()})";
        return $"Pro could not sign in to this layer. It is not shared with everyone, so Pro asks for {who} and a personal API key as the password. "
             + "Try again and fill in that box. (A layer shared with everyone loads without it; one shared only with your organization still needs it.)";
    }
}
