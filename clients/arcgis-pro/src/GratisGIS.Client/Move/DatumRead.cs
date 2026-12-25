// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.RegularExpressions;

namespace GratisGIS.Client.Move;

/// <summary>
/// Reads the datum a coordinate system sits on out of its well-known text, so the check can tell "this projection is on the WGS 84 datum, nothing shifts"
/// from "this needs a datum transformation". It names only what it is sure of: WGS 84 (4326) and NAD 83 (4269). Anything else, a sphere datum such as the
/// old Web Mercator 102113 included, is "not known" (null), which the check treats as a question, never as the same datum.
/// </summary>
public static class DatumRead
{
    private static readonly Regex Geog = new(@"GEOGCS\[""(?<g>[^""]*)""\s*,\s*DATUM\[""(?<d>[^""]*)""", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
    private static readonly Regex Geog2 = new(@"(?:GEOGCRS|BASEGEOGCRS)\[""(?<g>[^""]*)""\s*,\s*(?:ENSEMBLE|DATUM)\[""(?<d>[^""]*)""", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);

    private static readonly HashSet<string> Wgs84 = new(StringComparer.OrdinalIgnoreCase) { "D_WGS_1984", "WGS_1984", "World Geodetic System 1984", "World Geodetic System 1984 ensemble" };
    private static readonly HashSet<string> Nad83 = new(StringComparer.OrdinalIgnoreCase) { "D_North_American_1983", "North_American_Datum_1983", "North American Datum 1983" };

    /// <summary>4326 when the first geographic system in the text is on the WGS 84 datum, 4269 when it is NAD 83, and null for anything else or for text it cannot read.</summary>
    public static int? GeographicWkid(string? wkt)
    {
        if (string.IsNullOrWhiteSpace(wkt)) return null;
        var m = Geog.Match(wkt);
        if (!m.Success) m = Geog2.Match(wkt);
        if (!m.Success) return null;
        var datum = m.Groups["d"].Value.Trim();
        // The geographic system's own name must agree, so a custom system that only borrows a datum name is not taken for the standard one.
        var g = m.Groups["g"].Value.Trim();
        if (Wgs84.Contains(datum) && (g.Equals("GCS_WGS_1984", StringComparison.OrdinalIgnoreCase) || g.Equals("WGS 84", StringComparison.OrdinalIgnoreCase))) return 4326;
        if (Nad83.Contains(datum) && (g.Equals("GCS_North_American_1983", StringComparison.OrdinalIgnoreCase) || g.Equals("NAD83", StringComparison.OrdinalIgnoreCase))) return 4269;
        return null;
    }
}
