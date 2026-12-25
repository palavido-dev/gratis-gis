// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Globalization;
using System.Text.RegularExpressions;

namespace GratisGIS.Client.Move;

/// <summary>
/// Reads the datum a coordinate system sits on out of its well-known text, so the check can tell "this projection is on the WGS 84 datum, nothing shifts"
/// from "this needs a datum transformation". It names only what it is sure of: WGS 84 (4326) and NAD 83 (4269). Names are never enough: a custom system can
/// borrow the name GCS_WGS_1984 and still have another spheroid, a prime meridian that is not Greenwich, or a built-in shift (TOWGS84) to WGS 84. So the
/// spheroid's numbers must match, the prime meridian must be Greenwich at 0, there must be no built-in shift, and an authority code the text carries for
/// the geographic system must agree with the one found. Anything else, a sphere datum such as the old Web Mercator 102113 included, is "not known" (null),
/// which the check treats as a question, never as the same datum.
/// </summary>
public static class DatumRead
{
    private static readonly Regex Start = new(@"(?:GEOGCS|GEOGCRS|BASEGEOGCRS)\[", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
    private static readonly Regex Name = new(@"^[^""]*""(?<g>[^""]*)""", RegexOptions.CultureInvariant);
    private static readonly Regex DatumName = new(@"(?:DATUM|ENSEMBLE)\[""(?<d>[^""]*)""", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
    private static readonly Regex Spheroid = new(@"(?:SPHEROID|ELLIPSOID)\[""[^""]*""\s*,\s*(?<a>[-+0-9.eE]+)\s*,\s*(?<f>[-+0-9.eE]+)", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
    private static readonly Regex Prime = new(@"PRIMEM\[""[^""]*""\s*,\s*(?<v>[-+0-9.eE]+)", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
    private static readonly Regex Authority = new(@"AUTHORITY\[""EPSG""\s*,\s*""?(?<n>[0-9]+)""?\]", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);

    private static readonly HashSet<string> Wgs84 = new(StringComparer.OrdinalIgnoreCase) { "D_WGS_1984", "WGS_1984", "World Geodetic System 1984", "World Geodetic System 1984 ensemble" };
    private static readonly HashSet<string> Nad83 = new(StringComparer.OrdinalIgnoreCase) { "D_North_American_1983", "North_American_Datum_1983", "North American Datum 1983" };

    /// <summary>4326 when the first geographic system in the text is really on the WGS 84 datum, 4269 when it is really NAD 83, and null for anything else or for text it cannot verify.</summary>
    public static int? GeographicWkid(string? wkt)
    {
        if (string.IsNullOrWhiteSpace(wkt)) return null;
        var node = FirstNode(wkt);
        if (node is null) return null;
        var g = Name.Match(node.Substring(node.IndexOf('[')));
        var d = DatumName.Match(node);
        if (!g.Success || !d.Success) return null;
        var gname = g.Groups["g"].Value.Trim();
        var datum = d.Groups["d"].Value.Trim();

        // No built-in shift to WGS 84, and the prime meridian is Greenwich (0).
        if (Regex.IsMatch(node, @"TOWGS84\[", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)) return null;
        var pm = Prime.Match(node);
        if (pm.Success && (!Num(pm.Groups["v"].Value, out var pv) || pv != 0)) return null;

        // The spheroid must be there and its numbers must be the standard ones.
        var sp = Spheroid.Match(node);
        if (!sp.Success || !Num(sp.Groups["a"].Value, out var a) || !Num(sp.Groups["f"].Value, out var f)) return null;

        int? found = null;
        if (Wgs84.Contains(datum) && (gname.Equals("GCS_WGS_1984", StringComparison.OrdinalIgnoreCase) || gname.Equals("WGS 84", StringComparison.OrdinalIgnoreCase))
            && Near(a, 6378137.0, 0.001) && Near(f, 298.257223563, 0.000001)) found = 4326;
        else if (Nad83.Contains(datum) && (gname.Equals("GCS_North_American_1983", StringComparison.OrdinalIgnoreCase) || gname.Equals("NAD83", StringComparison.OrdinalIgnoreCase))
            && Near(a, 6378137.0, 0.001) && Near(f, 298.257222101, 0.000001)) found = 4269;
        if (found is null) return null;

        // A code the text states for the geographic system must be the one found (the last EPSG authority in the node is the system's own).
        var auth = Authority.Matches(node);
        if (auth.Count > 0 && int.TryParse(auth[^1].Groups["n"].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var code) && code != found
            && code != 6326 && code != 6269 && code != 7030 && code != 7019)
            return null;
        return found;
    }

    private static bool Num(string s, out double v) => double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out v) && double.IsFinite(v);

    private static bool Near(double a, double b, double tol) => Math.Abs(a - b) <= tol;

    /// <summary>The text of the first geographic system node, brackets balanced, or null.</summary>
    private static string? FirstNode(string wkt)
    {
        var m = Start.Match(wkt);
        if (!m.Success) return null;
        var depth = 0;
        for (var i = m.Index + m.Length - 1; i < wkt.Length; i++)
        {
            if (wkt[i] == '[') depth++;
            else if (wkt[i] == ']' && --depth == 0) return wkt.Substring(m.Index, i - m.Index + 1);
        }
        return null;
    }
}
