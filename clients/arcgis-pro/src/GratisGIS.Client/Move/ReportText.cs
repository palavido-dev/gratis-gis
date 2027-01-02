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
        // Walked a character at a time as whole characters, so ones outside the basic plane (two UTF-16 units) are judged as one, not as two halves.
        foreach (var rune in text.EnumerateRunes())
        {
            // Invisible formatting characters (direction marks, zero width joiners, the byte order mark, the tag characters U+E0000 to U+E007F) can make a line read
            // in another order than it is written, or carry text nobody sees. They are dropped.
            if (System.Text.Rune.GetUnicodeCategory(rune) == System.Globalization.UnicodeCategory.Format) continue;
            var blank = System.Text.Rune.IsControl(rune) || System.Text.Rune.IsWhiteSpace(rune);
            if (blank) { if (space) continue; space = true; sb.Append(' '); }
            else { space = false; sb.Append(rune.ToString()); }
            if (sb.Length > max) break;
        }
        var s = sb.ToString().TrimEnd();
        return s.Length > max ? s[..Math.Max(max - 3, 0)].TrimEnd() + "..." : s;
    }
}
