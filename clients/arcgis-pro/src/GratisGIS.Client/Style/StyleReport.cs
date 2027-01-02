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
    public static StyleTranslation TranslateSafely(string? cimJson, double latitudeDeg, bool? uploadedNow = null)
    {
        if (string.IsNullOrWhiteSpace(cimJson))
        {
            var empty = new StyleTranslation();
            empty.Report.Add(new ReportLine("Symbols", Fit.NotCarried, "The layer's symbols could not be read from Pro. The portal's defaults are used."));
            return empty;
        }
        try { return CimStyle.Translate(cimJson, latitudeDeg, uploadedNow); }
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

    /// <summary>How many layers came across the same, adjusted, or need a look. A layer needs a look when anything was left out.</summary>
    public sealed record Summary(int Total, int Same, int Adjusted, int NeedsLook, IReadOnlyList<string>? AdjustedNames = null, IReadOnlyList<string>? LookNames = null, IReadOnlyList<string>? AdjustedAreas = null)
    {
        /// <summary>"A", "A and B", "A, B and C", "A, B, C and 2 more".</summary>
        private static string NameList(IReadOnlyList<string> names) => names.Count switch
        {
            1 => names[0],
            2 => $"{names[0]} and {names[1]}",
            3 => $"{names[0]}, {names[1]} and {names[2]}",
            _ => $"{names[0]}, {names[1]}, {names[2]} and {names.Count - 3} more",
        };

        private static string Verb(IReadOnlyList<string> names, string one, string many) => names.Count == 1 ? one : many;

        private string Named()
        {
            var look = (LookNames ?? Array.Empty<string>()).Distinct(StringComparer.Ordinal).ToList();
            var adj = (AdjustedNames ?? Array.Empty<string>()).Distinct(StringComparer.Ordinal).ToList();
            var areas = AdjustedAreas is { Count: > 0 } a ? $" ({string.Join(", ", a)})" : "";
            var parts = new List<string>();
            if (look.Count > 0) parts.Add($"{NameList(look)} {Verb(look, "needs", "need")} a look.");
            if (adj.Count > 0) parts.Add($"{NameList(adj)} {Verb(adj, "was", "were")} adjusted to fit the portal{areas}. The details say how.");
            return string.Join(" ", parts);
        }

        /// <summary>One plain line: the layers that need a look or were adjusted, by name, or "All 3 layers came across as they are." Without names it keeps the layer count.</summary>
        public string Line
        {
            get
            {
                if (Total == 0) return "";
                if ((NeedsLook > 0 || Adjusted > 0) && ((LookNames?.Count ?? 0) + (AdjustedNames?.Count ?? 0)) == NeedsLook + Adjusted) return Named();
                var layers = $"{Total} layer{(Total == 1 ? "" : "s")}";
                if (NeedsLook > 0) return $"{NeedsLook} of {layers} {(NeedsLook == 1 ? "needs" : "need")} a look." + (Adjusted > 0 ? $" {Adjusted} {(Adjusted == 1 ? "was" : "were")} adjusted to fit." : "");
                if (Adjusted > 0) return $"{Adjusted} of {layers} {(Adjusted == 1 ? "was" : "were")} adjusted to fit the portal.";
                return Total == 1 ? "The look came across as it is." : $"All {layers} came across as they are.";
            }
        }

        public string Headline
        {
            get
            {
                var parts = new List<string>();
                if (Same > 0) parts.Add($"{Same} came across the same");
                if (Adjusted > 0) parts.Add($"{Adjusted} adjusted");
                if (NeedsLook > 0) parts.Add($"{NeedsLook} {(NeedsLook == 1 ? "needs" : "need")} a look");
                var layers = $"{Total} layer{(Total == 1 ? "" : "s")}";
                return Total == 0 ? "No layers." : $"{layers}: {string.Join(", ", parts)}.";
            }
        }
    }

    public static Summary Summarize(IEnumerable<(string Layer, StyleTranslation Style)> layers)
    {
        int total = 0, same = 0;
        var adjusted = new List<string>();
        var look = new List<string>();
        var areas = new List<string>();
        foreach (var (name, t) in layers)
        {
            total++;
            if (t.Report.Any(r => r.Fit == Fit.NotCarried)) look.Add(name);
            else if (t.Report.Any(r => r.Fit == Fit.Approximated))
            {
                adjusted.Add(name);
                foreach (var a in t.Report.Where(r => r.Fit == Fit.Approximated).Select(r => r.Area.ToLowerInvariant()))
                    if (!areas.Contains(a)) areas.Add(a);
            }
            else same++;
        }
        return new Summary(total, same, adjusted.Count, look.Count, adjusted, look, areas);
    }

    /// <summary>Said after a publish or update when Pro's layer groups are not carried over. A new map lists the layers one after another; an update keeps the portal map's own groups.</summary>
    public static string GroupsNote(IReadOnlyCollection<string> groups, bool forUpdate = false) => groups.Count == 0 ? "" :
        $"Layer groups in Pro ({string.Join(", ", groups.Take(5))}{(groups.Count > 5 ? $" and {groups.Count - 5} more" : "")}) are not carried over. "
        + (forUpdate ? "Layers added to the portal map go at the top, outside any group. The portal map's own groups are kept."
                     : "The portal map lists their layers one after another.");

    /// <summary>Said after a publish when a layer was already on the portal and the map points at it.</summary>
    public static string ReusedNote(IReadOnlyCollection<string> names) => names.Count == 0 ? "" :
        $"Already on the portal and reused: {string.Join(", ", names)}. Nothing saved on {(names.Count == 1 ? "that layer" : "those layers")} was changed. " +
        "The look described here is saved in the new map only.";

    /// <summary>Said after a publish when a layer was not on the portal and was uploaded as a new layer for this map.</summary>
    public static string UploadedNote(IReadOnlyCollection<string> names) => names.Count == 0 ? "" :
        $"Uploaded as new {(names.Count == 1 ? "layer" : "layers")}: {string.Join(", ", names)}. {(names.Count == 1 ? "It is" : "They are")} now on the portal and the new map uses {(names.Count == 1 ? "it" : "them")}. The source data was not changed.";

    /// <summary>The whole report as one text, for the Save button.</summary>
    public static string FullReport(string mapTitle, IReadOnlyCollection<(string Layer, StyleTranslation Style)> layers, IReadOnlyCollection<string> reused, IEnumerable<string> notes,
        IReadOnlyCollection<string>? uploaded = null)
    {
        var sb = new StringBuilder();
        sb.AppendLine($"GratisGIS publish report: {mapTitle}");
        sb.AppendLine(Summarize(layers).Headline);
        var reusedText = ReusedNote(reused);
        if (reusedText.Length > 0) { sb.AppendLine(); sb.AppendLine(reusedText); }
        var uploadedText = UploadedNote(uploaded ?? Array.Empty<string>());
        if (uploadedText.Length > 0) { sb.AppendLine(); sb.AppendLine(uploadedText); }
        var noteList = notes.ToList();
        if (noteList.Count > 0) { sb.AppendLine(); foreach (var n in noteList) sb.AppendLine(n); }
        sb.AppendLine();
        sb.AppendLine(Describe(layers));
        return sb.ToString().TrimEnd();
    }
}
