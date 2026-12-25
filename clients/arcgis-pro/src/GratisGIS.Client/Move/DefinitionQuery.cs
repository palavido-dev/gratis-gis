// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace GratisGIS.Client.Move;

// ====================================================================================================
// A layer's definition query (the where clause a Pro map applies) carried to the GratisGIS layer in the
// same map. The copy holds every row of the feature class, so without this the map would show more rows
// after the switch than before. Only plain cases are translated; anything else is refused with a reason,
// never guessed. The translated filter is then proved by counting rows on both sides (see QueryRowCounts).
// ====================================================================================================

/// <summary>One condition of a portal layer filter, in the portal's own operators.</summary>
public sealed record QueryClause(string Field, string Op, string Value);

/// <summary>A portal layer filter: every clause must match ("all") or at least one ("any").</summary>
public sealed record QueryFilter(string Combinator, IReadOnlyList<QueryClause> Clauses);

/// <summary>Either a filter or the plain reason the query was not translated.</summary>
public sealed record QueryTranslation(QueryFilter? Filter, string? Why)
{
    public bool Ok => Filter is not null;
}

public static class DefinitionQueryTranslator
{
    private const string Name = @"(?:""(?<f>[A-Za-z_][A-Za-z0-9_]*)""|\[(?<f>[A-Za-z_][A-Za-z0-9_]*)\]|(?<f>[A-Za-z_][A-Za-z0-9_]*))";
    private static readonly Regex Compare = new($@"^\s*{Name}\s*(?<op>>=|<=|>|<|=)\s*(?<v>-?\d+(?:\.\d+)?|'(?:[^']|'')*')\s*$", RegexOptions.CultureInvariant);
    private static readonly Regex NullTest = new($@"^\s*{Name}\s+IS\s+(?<not>NOT\s+)?NULL\s*$", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
    private static readonly Regex Like = new($@"^\s*{Name}\s+LIKE\s+'%(?<v>(?:[^'%_]|'')+)%'\s*$", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);

    /// <summary>The query as a portal filter, or why not. Empty text means no query and gives a filter with no clauses.</summary>
    public static QueryTranslation Translate(string? where)
    {
        if (string.IsNullOrWhiteSpace(where)) return new QueryTranslation(new QueryFilter("all", Array.Empty<QueryClause>()), null);
        var text = where.Trim();
        if (text.Contains('(') || text.Contains(')')) return Refuse("It uses brackets to group conditions, or a function.");
        if (text.Contains("--") || text.Contains("/*") || text.Contains(';')) return Refuse("It holds comments or more than one statement.");
        var (parts, joins) = Split(text);
        if (parts is null) return Refuse("It has a text value with an unclosed quote.");
        if (joins.Distinct(StringComparer.OrdinalIgnoreCase).Count() > 1) return Refuse("It mixes AND with OR. The portal filter holds one or the other.");
        var clauses = new List<QueryClause>();
        foreach (var part in parts)
        {
            var c = One(part, out var why);
            if (c is null) return Refuse(why!);
            clauses.Add(c);
        }
        var combinator = joins.Count > 0 && joins[0].Equals("OR", StringComparison.OrdinalIgnoreCase) ? "any" : "all";
        return new QueryTranslation(new QueryFilter(combinator, clauses), null);
    }

    private static QueryTranslation Refuse(string why) => new(null, why + " It is not carried to GratisGIS, so the layer is not switched.");

    private static QueryClause? One(string part, out string? why)
    {
        why = null;
        var m = Compare.Match(part);
        if (m.Success)
        {
            var v = m.Groups["v"].Value;
            var isText = v.StartsWith('\'');
            return new QueryClause(m.Groups["f"].Value, m.Groups["op"].Value == "=" ? "==" : m.Groups["op"].Value, isText ? v[1..^1].Replace("''", "'") : v);
        }
        m = NullTest.Match(part);
        if (m.Success) return new QueryClause(m.Groups["f"].Value, m.Groups["not"].Success ? "is-not-null" : "is-null", "");
        m = Like.Match(part);
        if (m.Success) return new QueryClause(m.Groups["f"].Value, "contains", m.Groups["v"].Value.Replace("''", "'"));
        why = Regex.IsMatch(part, @"<>|!=|\bNOT\b|\bIN\b|\bBETWEEN\b", RegexOptions.IgnoreCase)
            ? "It uses a test the portal reads differently for rows without a value (not equal, not like, in, between)."
            : $"The condition \"{ReportText.Clean(part, 60)}\" is not a plain field, comparison and value.";
        return null;
    }

    /// <summary>Splits on AND and OR outside quotes. Null when a quote is not closed.</summary>
    private static (List<string>? Parts, List<string> Joins) Split(string text)
    {
        var parts = new List<string>();
        var joins = new List<string>();
        var cur = new StringBuilder();
        var inQuote = false;
        for (var i = 0; i < text.Length; i++)
        {
            var ch = text[i];
            if (ch == '\'') { inQuote = !inQuote; cur.Append(ch); continue; }
            if (!inQuote && char.IsWhiteSpace(ch))
            {
                var rest = text.AsSpan(i);
                var trimmed = rest.TrimStart();
                var skip = rest.Length - trimmed.Length;
                foreach (var word in new[] { "AND", "OR" })
                {
                    if (trimmed.Length > word.Length && trimmed[..word.Length].Equals(word, StringComparison.OrdinalIgnoreCase) && char.IsWhiteSpace(trimmed[word.Length]))
                    {
                        parts.Add(cur.ToString());
                        joins.Add(word);
                        cur.Clear();
                        i += skip + word.Length;   // the loop moves past the space after the word
                        goto next;
                    }
                }
            }
            cur.Append(ch);
        next:;
        }
        if (inQuote) return (null, joins);
        parts.Add(cur.ToString());
        return (parts, joins);
    }
}

/// <summary>
/// How many rows each side shows with the definition query and without it, counted at the same moment. The switch with a query goes ahead only
/// when the portal shows exactly what SDE shows both ways; a translated query can be subtly different (text case, rows without a value).
/// </summary>
public sealed record QueryRowCounts(long SourceWith, long SourceWithout, long PortalWith, long PortalWithout)
{
    public bool Equal => SourceWith == PortalWith && SourceWithout == PortalWithout && SourceWith >= 0 && SourceWithout >= 0;
}
