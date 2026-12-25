// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Globalization;

namespace GratisGIS.Client.Move;

// ====================================================================================================
// How a coordinate transformation is written down, in ONE place, so the export and the shape check
// produce the same text for the same transformation. Two texts that differ are never taken as the same:
// the shape check then says "cannot compare" and names both.
// ====================================================================================================

public static class ShapeTransformation
{
    /// <summary>Written when the shapes are already in WGS 84 and no transformation was used.</summary>
    public const string None = "none";

    private const string NoStepPrefix = "no datum step, ";

    /// <summary>
    /// The text for a transformation from one coordinate system to another through an optional datum step. <paramref name="stepJson"/> is the step's own JSON
    /// (the whole of it, so a composite step keeps every part), or null when Pro used no datum step. The direction is the order of the two systems.
    /// </summary>
    public static string Format(int? fromWkid, int? toWkid, string? stepJson)
    {
        var join = $"{Wkid(fromWkid)} to {Wkid(toWkid)}";
        return string.IsNullOrWhiteSpace(stepJson) ? NoStepPrefix + join : $"{join}, {stepJson.Trim()}";
    }

    /// <summary>True when the text says no datum step was used. Between two different datums that can shift shapes by metres, so it is a warning, never a quiet default.</summary>
    public static bool IsNoStep(string? text) => text is not null && text.TrimStart().StartsWith(NoStepPrefix, StringComparison.Ordinal);

    /// <summary>
    /// Whether two well-known ids name the same coordinate system. Web Mercator has two ids on the WGS 84 datum: the latest (3857) and Esri's older 102100.
    /// 102113 is not one of them: it sits on a sphere, a datum Pro treats as different from WGS 84, so a transformation built for 3857 is not the one it would
    /// get. Anything else is the same only when the numbers are equal, and a missing or zero id is never the same as anything.
    /// </summary>
    public static bool SameWkid(int? a, int? b)
    {
        if (a is null or 0 || b is null or 0) return false;
        return a == b || (IsWebMercator(a.Value) && IsWebMercator(b.Value));
    }

    private static bool IsWebMercator(int w) => w is 3857 or 102100;

    private static string Wkid(int? w) => w is null or 0 ? "unknown" : w.Value.ToString(CultureInfo.InvariantCulture);
}
