// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Globalization;

namespace GratisGIS.Client.Move;

/// <summary>A domain on a source field, read from Pro. A coded value domain becomes the field's own list of code and label; a range stays a range.</summary>
public sealed record DomainDef(bool IsRange, IReadOnlyList<(string Code, string Label)> Values, double Min = 0, double Max = 0);

/// <param name="Drop">True for the fields Pro keeps by itself (shape length and area): they are not data and do not come across.</param>
public sealed record FieldDefinition(string Name, string? Alias, FieldKind Kind, int Length, int Precision, int Scale, bool Nullable, DomainDef? Domain = null, bool Drop = false)
{
    /// <summary>What on this field does not come across, in plain words (a range on a date field, for one). It is listed in the notes.</summary>
    public string? NotCarried { get; init; }
}

/// <summary>
/// Sets a portal layer's fields from what Pro says the source fields are. The portal's own probe of a file returns only a name and a coarse
/// type, so without this the copy would arrive with no pick lists, aliases, text lengths, required fields or integer and decimal difference.
/// Pure: the fields come from <see cref="FieldDefinition"/>, read by the add-in. A field that cannot be matched stops the move, never guessed at.
/// </summary>
public static class TargetSchema
{
    /// <summary>The layer with each probed field replaced by the source's own definition. Throws <see cref="MoveTargetException"/> when a source field is missing from the probe or a domain code does not fit its field.</summary>
    public static (Dictionary<string, object?> Layer, IReadOnlyList<string> Notes) Apply(Dictionary<string, object?> layer, IReadOnlyList<FieldDefinition> defs)
    {
        var probed = (List<Dictionary<string, object?>>)layer["fields"]!;
        var byName = defs.GroupBy(d => d.Name, StringComparer.OrdinalIgnoreCase).ToDictionary(g => g.Key, g => g.First(), StringComparer.OrdinalIgnoreCase);
        if (defs.GroupBy(d => d.Name, StringComparer.OrdinalIgnoreCase).Any(g => g.Count() > 1))
            throw new MoveTargetException("Two fields of the layer have names that differ only in case, so the copy cannot tell them apart.");

        var notes = new List<string>();
        var fields = new List<Dictionary<string, object?>>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var p in probed)
        {
            var name = (string)p["name"]!;
            if (!byName.TryGetValue(name, out var d))
            {
                notes.Add($"\"{name}\" is in the exported file but Pro does not list it as a field, so it keeps the portal's own reading of it.");
                fields.Add(p);
                continue;
            }
            seen.Add(d.Name);
            if (d.Drop) continue;
            if (d.NotCarried is { Length: > 0 } nc) notes.Add($"\"{name}\": {nc}");
            fields.Add(Build(p, d));
        }
        // A source field that the file does not carry would be lost in the copy.
        foreach (var d in defs)
            if (!d.Drop && !seen.Contains(d.Name) && d.Kind is not (FieldKind.ObjectId or FieldKind.Blob or FieldKind.Raster or FieldKind.Xml or FieldKind.Other))
                throw new MoveTargetException($"The field \"{d.Name}\" is not in the exported file, so it would be lost. Nothing was created.");
        var copy = new Dictionary<string, object?>(layer) { ["fields"] = fields };
        return (copy, notes);
    }

    private static Dictionary<string, object?> Build(Dictionary<string, object?> probed, FieldDefinition d)
    {
        var type = (string)probed["type"]!;
        var f = new Dictionary<string, object?>
        {
            ["name"] = (string)probed["name"]!,
            ["type"] = type,
            ["label"] = string.IsNullOrWhiteSpace(d.Alias) ? d.Name : d.Alias!.Trim(),
            ["nullable"] = d.Nullable,
        };
        var storage = new Dictionary<string, object?>();
        switch (d.Kind)
        {
            case FieldKind.Text when d.Length > 0: storage["maxLength"] = d.Length; break;
            case FieldKind.SmallInteger or FieldKind.Integer or FieldKind.BigInteger: storage["numberKind"] = "integer"; break;
            case FieldKind.Single or FieldKind.Double: storage["numberKind"] = "decimal"; break;
            case FieldKind.Decimal when d.Precision > 0: storage["numberKind"] = "decimal"; storage["precision"] = d.Precision; storage["scale"] = d.Scale; break;
            case FieldKind.Date or FieldKind.TimestampOffset: storage["withTime"] = true; break;
            case FieldKind.DateOnly: storage["withTime"] = false; break;
        }
        if (storage.Count > 0 && Fits(d.Kind, type)) f["storage"] = storage;
        if (d.Domain is { } dom) f["domain"] = Domain(d, type, dom);
        return f;
    }

    private static bool Fits(FieldKind k, string type) => k switch
    {
        FieldKind.Text => type == "string",
        FieldKind.SmallInteger or FieldKind.Integer or FieldKind.BigInteger or FieldKind.Single or FieldKind.Double or FieldKind.Decimal => type == "number",
        FieldKind.Date or FieldKind.TimestampOffset or FieldKind.DateOnly => type == "date",
        _ => false,
    };

    private static Dictionary<string, object?> Domain(FieldDefinition d, string type, DomainDef dom)
    {
        if (dom.IsRange)
        {
            if (type != "number") throw new MoveTargetException($"The range on \"{d.Name}\" needs a number field but the portal reads it as {type}. Nothing was created.");
            return new() { ["type"] = "range", ["min"] = dom.Min, ["max"] = dom.Max };
        }
        var values = new List<Dictionary<string, object?>>();
        foreach (var (code, label) in dom.Values)
        {
            object c = code;
            if (type == "number")
            {
                if (!double.TryParse(code, NumberStyles.Float, CultureInfo.InvariantCulture, out var n) || !double.IsFinite(n))
                    throw new MoveTargetException($"The pick list on \"{d.Name}\" has the code \"{code}\", which is not a number, and the field is a number field. Nothing was created.");
                c = n;
            }
            else if (type != "string")
                throw new MoveTargetException($"The pick list on \"{d.Name}\" sits on a {type} field, which the portal cannot give a list. Nothing was created.");
            values.Add(new() { ["code"] = c, ["label"] = label });
        }
        return new() { ["type"] = "coded-value", ["values"] = values };
    }
}
