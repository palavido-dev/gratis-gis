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
}
