// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>
/// Which extent may be handed to Pro when it ranks datum steps. Pro reads the extent in the layer's own coordinate system. An extent that
/// comes in another system (the map's, for instance) and is passed as it is lands in the wrong place, and Pro then ranks steps for that
/// other place: wrong steps, and no error. So an extent is used as it is only when its system is the layer's own.
/// </summary>
public enum DatumExtentPlan { UseAsIs, ProjectFirst, LeaveOut }

public static class DatumExtent
{
    public static DatumExtentPlan For(int? layerWkid, int? extentWkid)
    {
        if (layerWkid is null or 0) return DatumExtentPlan.LeaveOut;
        if (extentWkid is null or 0) return DatumExtentPlan.LeaveOut;
        return ShapeTransformation.SameWkid(layerWkid.Value, extentWkid.Value) ? DatumExtentPlan.UseAsIs : DatumExtentPlan.ProjectFirst;
    }

    /// <summary>The smallest area worth asking Pro about, in metres: about 10 km across. A layer of a few hundred feet gives Pro too little to rank on.</summary>
    public const double MinSpanMetres = 10_000;

    /// <summary>
    /// Pads a small extent around its centre to at least <paramref name="minSpan"/> in each direction (in the extent's own units); a larger
    /// extent is returned as it is. Not a number (empty or unknown extent) gives null so the caller leaves the extent out.
    /// </summary>
    public static (double XMin, double YMin, double XMax, double YMax)? Widen(double xMin, double yMin, double xMax, double yMax, double minSpan)
    {
        if (double.IsNaN(xMin) || double.IsNaN(yMin) || double.IsNaN(xMax) || double.IsNaN(yMax)) return null;
        if (double.IsInfinity(xMin) || double.IsInfinity(yMin) || double.IsInfinity(xMax) || double.IsInfinity(yMax)) return null;
        if (xMax < xMin || yMax < yMin || !(minSpan > 0)) return null;
        (double lo, double hi) Grow(double a, double b)
        {
            if (b - a >= minSpan) return (a, b);
            var mid = (a + b) / 2;
            return (mid - minSpan / 2, mid + minSpan / 2);
        }
        var x = Grow(xMin, xMax);
        var y = Grow(yMin, yMax);
        return (x.lo, y.lo, x.hi, y.hi);
    }
}
