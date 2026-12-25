// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>Text that came from outside (a row id from the source, an exception from the Pro SDK) made fit for a report line.</summary>
public static class ReportText
{
    public const int LineMax = 200;
    public const int IdMax = 60;

    /// <summary>Invisible direction and joining marks are dropped, control characters (new lines, tabs, escapes) become a space, runs of spaces become one, and the text is cut at <paramref name="max"/> characters with "..." at the cut.</summary>
    public static string Clean(string? text, int max = LineMax)
    {
        if (string.IsNullOrEmpty(text)) return "";
        var sb = new System.Text.StringBuilder(Math.Min(text.Length, max + 3));
        var space = true;
        foreach (var ch in text)
        {
            // Invisible formatting characters (direction marks, zero width joiners, the byte order mark) can make a line read in another order than it is written. They are dropped.
            if (char.GetUnicodeCategory(ch) == System.Globalization.UnicodeCategory.Format) continue;
            var c = char.IsControl(ch) || char.IsWhiteSpace(ch) ? ' ' : ch;
            if (c == ' ') { if (space) continue; space = true; }
            else space = false;
            sb.Append(c);
            if (sb.Length > max) break;
        }
        var s = sb.ToString().TrimEnd();
        return s.Length > max ? s[..Math.Max(max - 3, 0)].TrimEnd() + "..." : s;
    }
}
