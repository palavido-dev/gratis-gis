// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text;

namespace GratisGIS.Client.Style;

/// <summary>Turns translations into the plain text shown to the person after a publish. Styling never makes a publish fail.</summary>
public static class StyleReport
{
    /// <summary>
    /// Translates a layer's CIM, always. A missing definition or any failure while reading it gives the portal's
    /// defaults and a report line, never an exception, so a styling problem cannot stop a publish.
    /// </summary>
    public static StyleTranslation TranslateSafely(string? cimJson, double latitudeDeg)
    {
        if (string.IsNullOrWhiteSpace(cimJson))
        {
            var empty = new StyleTranslation();
            empty.Report.Add(new ReportLine("Symbols", Fit.NotCarried, "The layer's symbols could not be read from Pro. The portal's defaults are used."));
            return empty;
        }
        try { return CimStyle.Translate(cimJson, latitudeDeg); }
        catch (Exception)
        {
            var failed = new StyleTranslation();
            failed.Report.Add(new ReportLine("Symbols", Fit.NotCarried, "The layer's symbols could not be read. The portal's defaults are used."));
            return failed;
        }
    }

    /// <summary>
    /// One block per layer. Things that came across the same are only counted, so the lines the person needs
    /// (close but not the same, left out) are easy to find.
    /// </summary>
    public static string Describe(IEnumerable<(string Layer, StyleTranslation Style)> layers)
    {
        var sb = new StringBuilder();
        foreach (var (name, t) in layers)
        {
            var left = t.Report.Where(r => r.Fit == Fit.NotCarried).Select(r => r.Detail).Distinct().ToList();
            var close = t.Report.Where(r => r.Fit == Fit.Approximated).Select(r => r.Detail).Distinct().ToList();
            var same = t.Report.Count(r => r.Fit == Fit.Carried);
            sb.Append(name).Append(": ");
            if (left.Count == 0 && close.Count == 0) { sb.AppendLine("everything came across."); continue; }
            sb.AppendLine($"{same} thing{(same == 1 ? "" : "s")} came across the same, {close.Count} close, {left.Count} left out.");
            foreach (var d in left) sb.Append("   Left out: ").AppendLine(d);
            foreach (var d in close) sb.Append("   Close: ").AppendLine(d);
        }
        return sb.ToString().TrimEnd();
    }
}
