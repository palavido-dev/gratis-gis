// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: written without Pro to compile in.
using System.Windows;
using System.Windows.Media;

namespace GratisGIS.ProAddIn;

/// <summary>
/// Colours for the add-in's own panels and dialogs. The light or dark choice is read from a brush Pro
/// itself supplies (its default text colour), so it follows whichever theme Pro is showing when a
/// pane or dialog opens. The controls then take these brushes through DynamicResource keys named Gg.*.
/// </summary>
internal static class Theme
{
    /// <summary>Pro's default text is light on its dark theme and dark on its light theme.</summary>
    public static bool IsDark()
    {
        if (Application.Current?.TryFindResource("Esri_TextStyleDefaultBrush") is SolidColorBrush b)
        {
            var c = b.Color;
            return 0.299 * c.R + 0.587 * c.G + 0.114 * c.B > 128;
        }
        return false;
    }

    public static ResourceDictionary Palette()
    {
        var dark = IsDark();
        var d = new ResourceDictionary();
        void Set(string key, string hex) => d["Gg." + key] = Freeze(new SolidColorBrush((Color)ColorConverter.ConvertFromString(hex)));
        Set("Bg", dark ? "#2B2B2B" : "#F5F5F5");
        Set("Bg2", dark ? "#333333" : "#EBEBEB");
        Set("Border", dark ? "#4A4A4A" : "#C8C8C8");
        Set("Text", dark ? "#E6E6E6" : "#222222");
        Set("Text2", dark ? "#A8A8A8" : "#666666");
        Set("Accent", dark ? "#4AA3FF" : "#0079C1");
        Set("OnAccent", dark ? "#06131F" : "#FFFFFF");
        Set("Teal", dark ? "#1FA89D" : "#0B6E69");
        Set("Sel", dark ? "#2F4A66" : "#CDE4F7");
        Set("Hover", dark ? "#3A3A3A" : "#E3E3E3");
        Set("Input", dark ? "#242424" : "#FFFFFF");
        Set("Button", dark ? "#404040" : "#E8E8E8");
        Set("ButtonHover", dark ? "#4C4C4C" : "#DADADA");
        // A disabled button is flat and muted but its label stays readable (contrast above 4.5 to 1 against its own fill, in both themes).
        Set("DisabledBg", dark ? "#303030" : "#E4E4E4");
        Set("DisabledBorder", dark ? "#474747" : "#CFCFCF");
        Set("DisabledText", dark ? "#B4B4B4" : "#5F5F5F");
        Set("PrimaryDisabledBg", dark ? "#2D4C6B" : "#BBD7EC");
        Set("PrimaryDisabledBorder", dark ? "#3D6288" : "#9CC3E0");
        Set("PrimaryDisabledText", dark ? "#D3E4F5" : "#1F4A6E");
        Set("OkText", dark ? "#7FD6A0" : "#17683A");
        Set("OkBg", dark ? "#24402F" : "#DDF1E4");
        Set("WarnText", dark ? "#F0C060" : "#7A4F00");
        Set("WarnBg", dark ? "#4A3E20" : "#FBEBC8");
        Set("StopText", dark ? "#F59A92" : "#A8221A");
        Set("StopBg", dark ? "#4D2B28" : "#F8DAD7");
        Set("Err", dark ? "#3B2523" : "#FDE8E5");
        Set("ErrBorder", dark ? "#A5463B" : "#C0392B");
        return d;
    }

    private static T Freeze<T>(T f) where T : Freezable { f.Freeze(); return f; }
}
