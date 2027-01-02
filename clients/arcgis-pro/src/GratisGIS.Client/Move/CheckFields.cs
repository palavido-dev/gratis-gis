// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

// ====================================================================================================
// Which source fields the check compares, and as what. The row's id and the object id are not values to compare, and a field the copy does not
// carry (binary, raster, xml, anything unknown) is left out BY NAME so the report says so. Nothing is left out silently.
// ====================================================================================================

public sealed record CheckFieldPlan(IReadOnlyDictionary<string, HashKind> Kinds, IReadOnlyList<string> LeftOut);

public static class CheckFields
{
    /// <param name="fields">The layer's fields other than its shape.</param>
    /// <param name="notCarried">Fields the copy does not carry by design (the shape length and area Pro keeps by itself).</param>
    public static CheckFieldPlan Plan(IEnumerable<(string Name, FieldKind Kind)> fields, IEnumerable<string>? notCarried = null)
    {
        var skip = new HashSet<string>(notCarried ?? Array.Empty<string>(), StringComparer.OrdinalIgnoreCase);
        var kinds = new Dictionary<string, HashKind>(StringComparer.Ordinal);
        var left = new List<string>();
        foreach (var (name, kind) in fields)
        {
            if (kind is FieldKind.ObjectId or FieldKind.GlobalId) continue; // the row's id is how rows are paired, not a value
            if (skip.Contains(name)) { left.Add(name); continue; }
            var h = HashKindFor(kind);
            if (h is null) left.Add(name); else kinds[name] = h.Value;
        }
        return new CheckFieldPlan(kinds, left);
    }

    public static HashKind? HashKindFor(FieldKind k) => k switch
    {
        FieldKind.Text => HashKind.Text,
        FieldKind.SmallInteger or FieldKind.Integer or FieldKind.BigInteger => HashKind.Int,
        FieldKind.Single or FieldKind.Double or FieldKind.Decimal => HashKind.Double,
        FieldKind.Date => HashKind.DateTime,
        FieldKind.DateOnly => HashKind.DateOnly,
        FieldKind.TimeOnly => HashKind.TimeOnly,
        FieldKind.TimestampOffset => HashKind.OffsetDateTime,
        FieldKind.Guid => HashKind.Guid,
        _ => null,
    };
}
