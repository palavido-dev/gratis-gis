// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;
using GratisGIS.Client.Move;
using GratisGIS.Client.Publish;
using Xunit;

namespace GratisGIS.Client.Tests;

public class TargetSchemaTests
{
    private static Dictionary<string, object?> Layer(params (string Name, string Type)[] f) =>
        DataLayerEnvelope.LayerFromProbe(new ProbeLayer("Parcels", "Polygon", f.Select(x => new ProbeField(x.Name, x.Type)).ToList(), 0));

    private static JsonElement Field(Dictionary<string, object?> layer, string name)
    {
        var doc = JsonDocument.Parse(JsonSerializer.Serialize(layer));
        foreach (var f in doc.RootElement.GetProperty("fields").EnumerateArray())
            if (f.GetProperty("name").GetString() == name) return f.Clone();
        throw new Xunit.Sdk.XunitException("no field " + name);
    }

    [Fact]
    public void Alias_required_length_and_integer_come_from_pro()
    {
        var (l, notes) = TargetSchema.Apply(Layer(("Owner", "string"), ("Units", "number"), ("Area", "number")), new FieldDefinition[]
        {
            new("Owner", "Owner name", FieldKind.Text, 40, 0, 0, false),
            new("Units", null, FieldKind.Integer, 0, 0, 0, true),
            new("Area", "Area", FieldKind.Double, 0, 0, 0, true),
        });
        Assert.Empty(notes);
        var o = Field(l, "Owner");
        Assert.Equal("Owner name", o.GetProperty("label").GetString());
        Assert.False(o.GetProperty("nullable").GetBoolean());
        Assert.Equal(40, o.GetProperty("storage").GetProperty("maxLength").GetInt32());
        var u = Field(l, "Units");
        Assert.Equal("Units", u.GetProperty("label").GetString());
        Assert.Equal("integer", u.GetProperty("storage").GetProperty("numberKind").GetString());
        Assert.Equal("decimal", Field(l, "Area").GetProperty("storage").GetProperty("numberKind").GetString());
    }

    [Fact]
    public void Coded_domain_on_a_text_field_keeps_codes_and_labels()
    {
        var (l, _) = TargetSchema.Apply(Layer(("Status", "string")), new FieldDefinition[]
        {
            new("Status", null, FieldKind.Text, 5, 0, 0, true, new DomainDef(false, new[] { ("A", "Active"), ("R", "Retired") })),
        });
        var d = Field(l, "Status").GetProperty("domain");
        Assert.Equal("coded-value", d.GetProperty("type").GetString());
        Assert.Equal("A", d.GetProperty("values")[0].GetProperty("code").GetString());
        Assert.Equal("Retired", d.GetProperty("values")[1].GetProperty("label").GetString());
    }

    [Fact]
    public void Coded_domain_on_a_number_field_gets_number_codes_and_a_bad_code_stops()
    {
        var ok = TargetSchema.Apply(Layer(("Cls", "number")), new FieldDefinition[]
        { new("Cls", null, FieldKind.Integer, 0, 0, 0, true, new DomainDef(false, new[] { ("1", "One"), ("2", "Two") })) });
        Assert.Equal(1, Field(ok.Layer, "Cls").GetProperty("domain").GetProperty("values")[0].GetProperty("code").GetDouble());
        Assert.Throws<MoveTargetException>(() => TargetSchema.Apply(Layer(("Cls", "number")), new FieldDefinition[]
        { new("Cls", null, FieldKind.Integer, 0, 0, 0, true, new DomainDef(false, new[] { ("x", "Bad") })) }));
    }

    [Fact]
    public void Range_domain_needs_a_number_field()
    {
        var (l, _) = TargetSchema.Apply(Layer(("Depth", "number")), new FieldDefinition[]
        { new("Depth", null, FieldKind.Double, 0, 0, 0, true, new DomainDef(true, Array.Empty<(string, string)>(), 0, 50)) });
        Assert.Equal(50, Field(l, "Depth").GetProperty("domain").GetProperty("max").GetDouble());
        Assert.Throws<MoveTargetException>(() => TargetSchema.Apply(Layer(("Depth", "string")), new FieldDefinition[]
        { new("Depth", null, FieldKind.Text, 5, 0, 0, true, new DomainDef(true, Array.Empty<(string, string)>(), 0, 50)) }));
    }

    [Fact]
    public void Shape_measures_are_dropped()
    {
        var (l, _) = TargetSchema.Apply(Layer(("Owner", "string"), ("Shape_Length", "number")), new FieldDefinition[]
        { new("Owner", null, FieldKind.Text, 10, 0, 0, true), new("Shape_Length", null, FieldKind.Double, 0, 0, 0, true, null, Drop: true) });
        Assert.Throws<Xunit.Sdk.XunitException>(() => Field(l, "Shape_Length"));
    }

    [Fact]
    public void A_source_field_missing_from_the_file_stops_but_the_object_id_does_not()
    {
        Assert.Throws<MoveTargetException>(() => TargetSchema.Apply(Layer(("Owner", "string")), new FieldDefinition[]
        { new("Owner", null, FieldKind.Text, 10, 0, 0, true), new("Notes", null, FieldKind.Text, 10, 0, 0, true) }));
        var (l, _) = TargetSchema.Apply(Layer(("Owner", "string")), new FieldDefinition[]
        { new("OBJECTID", null, FieldKind.ObjectId, 0, 0, 0, false), new("Owner", null, FieldKind.Text, 10, 0, 0, true) });
        Assert.Equal("Owner", Field(l, "Owner").GetProperty("name").GetString());
    }

    [Fact]
    public void A_probed_field_pro_does_not_list_is_kept_and_named()
    {
        var (l, notes) = TargetSchema.Apply(Layer(("Owner", "string"), ("Extra", "string")), new FieldDefinition[] { new("Owner", null, FieldKind.Text, 10, 0, 0, true) });
        Assert.Single(notes);
        Assert.Contains("Extra", notes[0]);
        Assert.Equal("Extra", Field(l, "Extra").GetProperty("name").GetString());
    }

    [Fact]
    public void Dates_say_whether_they_hold_a_time_and_names_match_ignoring_case()
    {
        var (l, _) = TargetSchema.Apply(Layer(("BUILT", "date"), ("Seen", "date")), new FieldDefinition[]
        { new("Built", null, FieldKind.DateOnly, 0, 0, 0, true), new("seen", null, FieldKind.Date, 0, 0, 0, true) });
        Assert.False(Field(l, "BUILT").GetProperty("storage").GetProperty("withTime").GetBoolean());
    }

    [Fact]
    public void Names_that_differ_only_in_case_stop()
    {
        Assert.Throws<MoveTargetException>(() => TargetSchema.Apply(Layer(("A", "string")), new FieldDefinition[]
        { new("A", null, FieldKind.Text, 1, 0, 0, true), new("a", null, FieldKind.Text, 1, 0, 0, true) }));
    }

    [Fact]
    public void What_is_not_carried_is_named_in_the_notes()
    {
        var (_, notes) = TargetSchema.Apply(Layer(("Seen", "date")), new FieldDefinition[]
        { new("Seen", null, FieldKind.Date, 0, 0, 0, true) { NotCarried = "The allowed range on this field is not carried." } });
        Assert.Single(notes);
        Assert.StartsWith("\"Seen\":", notes[0]);
    }
}
