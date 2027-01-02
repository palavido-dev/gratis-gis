// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace GratisGIS.Client.Move;

// ====================================================================================================
// A layer's definition query (the where clause a Pro map applies) carried to the layer after the switch.
// The copy holds every row of the feature class, so without this the map would show more rows after the
// switch than before. The query belongs to this map's layer in Pro, never to the portal layer: it is one
// map's view, and a filter on the portal layer would change what everyone else sees. After the repoint, Pro
// sends it to the portal's FeatureServer as an Esri where, so what matters is how that parser reads it.
//
// Only a small, plain set is carried: whole number and number fields compared with numbers, text fields
// compared with = or <> to a text value or tested with IN and a list of text values, and tests for no value
// on number fields, joined by AND only or OR only. Names are looked up in the copy's field names (they can
// differ from SDE). Dates, LIKE, brackets, functions and everything else are refused with the reason, never
// guessed. Text is the risky part, because the portal compares it exactly (case, padding, empty text) and
// the source may not; nothing here decides that. The result is proved by comparing the ids of the rows each
// side shows (see QueryProof), and a difference refuses the switch.
// ====================================================================================================

/// <summary>How the copy stores a field, as far as the query rules need to know.</summary>
public enum QueryFieldKind { WholeNumber, Number, Text, Other }

/// <param name="PortalName">The field's name in the copy, which the portal's where clause must use.</param>
public sealed record CopyQueryField(string PortalName, QueryFieldKind Kind);

/// <summary>Either the query rewritten for the portal, or the plain reason it was not.</summary>
public sealed record QueryTranslation(string? Where, string? Why)
{
    public bool Ok => Where is not null;
}

public static class DefinitionQueryTranslator
{
    private const string Name = @"(?:""(?<f>[A-Za-z_][A-Za-z0-9_]*)""|\[(?<f>[A-Za-z_][A-Za-z0-9_]*)\]|(?<f>[A-Za-z_][A-Za-z0-9_]*))";
    private static readonly Regex Compare = new($@"^\s*{Name}\s*(?<op><>|!=|>=|<=|>|<|=)\s*(?<v>-?[0-9]+(?:\.[0-9]+)?)\s*$", RegexOptions.CultureInvariant);
    private static readonly Regex TextCompare = new($@"^\s*{Name}\s*(?<op><>|!=|=)\s*\u0001(?<v>[0-9]+)\u0001\s*$", RegexOptions.CultureInvariant);
    private static readonly Regex InTest = new($@"^\s*{Name}\s+IN\s+\u0002(?<v>[0-9]+)\u0002\s*$", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
    private static readonly Regex InList = new(@"\s+IN\s*\(\s*(?<items>\u0001[0-9]+\u0001(?:\s*,\s*\u0001[0-9]+\u0001)*)\s*\)", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
    private static readonly Regex NullTest = new($@"^\s*{Name}\s+IS\s+(?<not>NOT\s+)?NULL\s*$", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);

    /// <summary>
    /// The query rewritten with the copy's field names, or why not. Empty text means no query and gives an empty where.
    /// <paramref name="fields"/> is keyed by the source field name, whatever its capitals.
    /// </summary>
    public static QueryTranslation Translate(string? where, IReadOnlyDictionary<string, CopyQueryField>? fields)
    {
        if (string.IsNullOrWhiteSpace(where)) return new QueryTranslation("", null);
        if (fields is null) return Refuse("The fields of the copy were not read, so the names in it cannot be matched.");
        var byName = new Dictionary<string, CopyQueryField>(fields, StringComparer.OrdinalIgnoreCase);
        var text = where.Trim();
        if (text.Any(char.IsControl)) return Refuse("It holds control characters.");
        // Text values are taken out first, so that brackets, comments, AND and OR inside a value are not read as the language. A quote left over has no partner.
        var literals = new List<string>();
        text = Regex.Replace(text, @"'(?:[^']|'')*'", m => { literals.Add(m.Value); return $"\u0001{literals.Count - 1}\u0001"; }, RegexOptions.CultureInvariant);
        if (text.Contains('\'')) return Refuse("It has a text value that is not closed.");
        // A list of text values after IN is the one use of brackets that is carried; it is set aside the same way.
        var lists = new List<string[]>();
        text = InList.Replace(text, m =>
        {
            lists.Add(Regex.Matches(m.Groups["items"].Value, "\u0001(\\d+)\u0001").Select(x => literals[int.Parse(x.Groups[1].Value, CultureInfo.InvariantCulture)]).ToArray());
            return $" IN \u0002{lists.Count - 1}\u0002";
        });
        if (text.Contains('(') || text.Contains(')')) return Refuse("It uses brackets to group conditions, or a function.");
        if (text.Contains("--") || text.Contains("/*") || text.Contains(';')) return Refuse("It holds comments or more than one statement.");
        var (parts, joins) = Split(text);
        if (joins.Distinct(StringComparer.OrdinalIgnoreCase).Count() > 1) return Refuse("It mixes AND with OR. Only one of them is carried.");
        var rebuilt = new List<string>();
        foreach (var part in parts)
        {
            var c = One(part, byName, literals, lists, out var why);
            if (c is null) return Refuse(why!);
            rebuilt.Add(c);
        }
        return new QueryTranslation(string.Join(joins.Count > 0 && joins[0].Equals("OR", StringComparison.OrdinalIgnoreCase) ? " OR " : " AND ", rebuilt), null);
    }

    /// <summary>Every field name is quoted, so a field called DATE or IN is never read as a word of the language.</summary>
    private static string Quote(string name) => "\"" + name + "\"";

    private static QueryTranslation Refuse(string why) => new(null, why + " It is not carried to GratisGIS, so the layer is not switched.");

    private static string? One(string part, Dictionary<string, CopyQueryField> byName, List<string> literals, List<string[]> lists, out string? why)
    {
        why = null;
        var tm = TextCompare.Match(part);
        if (tm.Success)
        {
            var src = tm.Groups["f"].Value;
            if (!byName.TryGetValue(src, out var tf)) { why = $"The field {src} is not in the copy."; return null; }
            if (tf.Kind != QueryFieldKind.Text) { why = $"{src} is not a text field in the copy, and it is compared with text."; return null; }
            var op = tm.Groups["op"].Value == "!=" ? "<>" : tm.Groups["op"].Value;
            return $"{Quote(tf.PortalName)} {op} {literals[int.Parse(tm.Groups["v"].Value, CultureInfo.InvariantCulture)]}";
        }
        var im = InTest.Match(part);
        if (im.Success)
        {
            var src = im.Groups["f"].Value;
            if (!byName.TryGetValue(src, out var inf)) { why = $"The field {src} is not in the copy."; return null; }
            if (inf.Kind != QueryFieldKind.Text) { why = $"{src} is not a text field in the copy, and it is tested against a list of text."; return null; }
            return $"{Quote(inf.PortalName)} IN ({string.Join(", ", lists[int.Parse(im.Groups["v"].Value, CultureInfo.InvariantCulture)])})";
        }
        var m = Compare.Match(part);
        if (m.Success)
        {
            var src = m.Groups["f"].Value;
            if (!byName.TryGetValue(src, out var f)) { why = $"The field {src} is not in the copy."; return null; }
            var op = m.Groups["op"].Value == "!=" ? "<>" : m.Groups["op"].Value;
            var v = m.Groups["v"].Value;
            if (f.Kind is QueryFieldKind.Other or QueryFieldKind.Text) { why = $"{src} is not a number field in the copy."; return null; }
            if (f.Kind == QueryFieldKind.Number && (op is "=" or "<>")) { why = $"{src} holds decimal numbers, which are not compared for equal or not equal."; return null; }
            if (f.Kind == QueryFieldKind.WholeNumber && v.Contains('.')) { why = $"{src} holds whole numbers and is compared with a decimal number."; return null; }
            return $"{Quote(f.PortalName)} {op} {v}";
        }
        m = NullTest.Match(part);
        if (m.Success)
        {
            var src = m.Groups["f"].Value;
            if (!byName.TryGetValue(src, out var f)) { why = $"The field {src} is not in the copy."; return null; }
            // On text, GratisGIS may later store a cleared field as empty text where the old database held no value, and rows would move in or out unseen.
            if (f.Kind is QueryFieldKind.Other or QueryFieldKind.Text) { why = $"{src} is not a number field in the copy, and a test for no value on other fields could change which rows show once people edit."; return null; }
            return $"{Quote(f.PortalName)} IS {(m.Groups["not"].Success ? "NOT " : "")}NULL";
        }
        why = $"The condition \"{ReportText.Clean(part, 60)}\" is not a plain field, comparison and number, or a test for no value.";
        return null;
    }

    /// <summary>Splits on AND and OR outside quotes (there are no quotes left by now).</summary>
    private static (List<string> Parts, List<string> Joins) Split(string text)
    {
        var parts = new List<string>();
        var joins = new List<string>();
        var pieces = Regex.Split(text, @"\s+(AND|OR)\s+", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        for (var i = 0; i < pieces.Length; i++)
        {
            if (i % 2 == 0) parts.Add(pieces[i]);
            else joins.Add(pieces[i].ToUpperInvariant());
        }
        return (parts, joins);
    }
}

/// <summary>
/// What proves the portal shows the same rows as SDE with the query: the number of rows with and without it, and a digest of the ids of the rows
/// with it, on both sides, taken at one moment. The ids are the move's own row ids (the pairing the row comparison already uses), so two different
/// sets of the same size do not pass. <paramref name="Where"/> is the rewritten where clause both sides were measured with; the plan requires it to be
/// the one it would set.
/// </summary>
public sealed record QueryProof(string Where, long SourceWith, long SourceWithout, string SourceDigest, long PortalWith, long PortalWithout, string PortalDigest, string SourceWhere = "", string SourceAllDigest = "", string PortalAllDigest = "")
{
    public bool Equal => SourceWith >= 0 && SourceWithout >= 0 && SourceWith == PortalWith && SourceWithout == PortalWithout
        && SourceDigest.Length > 0 && string.Equals(SourceDigest, PortalDigest, StringComparison.Ordinal)
        && SourceAllDigest.Length > 0 && string.Equals(SourceAllDigest, PortalAllDigest, StringComparison.Ordinal);

    /// <summary>
    /// Equal rows are a proof of the rewrite only when today's rows can tell a right rewrite from a wrong one: the query must show some rows but not all of
    /// them, on both sides. With none (or every row) a rewrite that always came out false, or always true, or a portal that answered a query it could not
    /// run with an empty list, looks exactly the same.
    /// </summary>
    public bool Informative => SourceWith > 0 && PortalWith > 0 && SourceWith < SourceWithout && PortalWith < PortalWithout;

    public bool Proven => Equal && Informative;

    /// <summary>A digest of a set of row ids: lowercase, sorted, one per line, SHA-256 as hex. The same on both sides, whatever order they were read in.</summary>
    public static string Digest(IEnumerable<string> ids)
    {
        var sorted = ids.Select(RowComparison.NormalizeId).OrderBy(i => i, StringComparer.Ordinal).ToList();
        var bytes = System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes(string.Join("\n", sorted)));
        return Convert.ToHexString(bytes).ToLowerInvariant();
    }
}
