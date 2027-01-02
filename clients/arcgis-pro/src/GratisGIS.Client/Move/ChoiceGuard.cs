// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

// ====================================================================================================
// The copy applies the choices it has been built to apply, and only those. A choice it does not apply yet would be said yes to on the Check
// screen and then quietly not happen, so the copy stays off for a layer that uses one. The list shrinks as each choice is built.
// ====================================================================================================

public static class ChoiceGuard
{
    /// <summary>The choices on this layer that the copy does not apply yet, in words. Empty means every choice made is applied.</summary>
    public static IReadOnlyList<string> NotApplied(LayerChoices c)
    {
        var l = new List<string>();
        if (c.Renames.Count > 0) l.Add("renamed fields");
        if (c.LeaveOutFields.Count > 0) l.Add("fields left out");
        if (c.NumbersAsText.Count > 0) l.Add("numbers kept as text");
        if (c.CutLongText.Count > 0) l.Add("long text cut");
        if (c.EmptyNotANumber.Count > 0) l.Add("empty instead of not a number");
        if (c.DateZones.Count > 0) l.Add("time zones for dates");
        if (c.ZmKeptAsFields) l.Add("Z and M kept as number fields");
        if (c.UsePortalList.Count > 0) l.Add("pick lists chosen");
        if (c.SkipOversizeAttachments) l.Add("skipping large files");
        return l;
    }

    /// <summary>One sentence for the button's reason, or null when nothing is held back.</summary>
    public static string? Why(LayerChoices c, string layerName)
    {
        var n = NotApplied(c);
        return n.Count == 0 ? null : $"{layerName} uses choices the copy does not apply yet ({string.Join(", ", n)}), so the copy stays off for it. Undo those choices to copy it as it is.";
    }
}
