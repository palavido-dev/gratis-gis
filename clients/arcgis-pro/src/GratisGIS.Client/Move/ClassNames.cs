// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>Compares feature class names that a geodatabase may qualify differently (database.owner.name, owner.name or the plain name).</summary>
public static class ClassNames
{
    public static string Bare(string? name)
    {
        var s = (name ?? "").Trim();
        var i = s.LastIndexOf('.');
        return (i >= 0 ? s[(i + 1)..] : s).Trim();
    }

    /// <summary>True when one of the names is this class. An empty class name matches nothing.</summary>
    public static bool Lists(IEnumerable<string> names, string? className)
    {
        var mine = Bare(className);
        return mine.Length > 0 && names.Any(n => string.Equals(Bare(n), mine, StringComparison.OrdinalIgnoreCase));
    }
}
