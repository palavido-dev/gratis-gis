// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text;
using System.Text.Json;
using GratisGIS.Client.Move;

namespace GratisGIS.Client.Tests;

/// <summary>
/// The shared row hash fixture is written by the server's spec and read here, so C# and the server are held to the
/// same bytes. Every case must give the same attribute stream, hash, unfit fields and geometry hash.
/// </summary>
public class RowHashFixtureTests
{
    private static readonly JsonDocument Fixture = JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Fixtures", "row-hash-v2.json")));

    /// <summary>A JSON string with its escapes undone, by hand, because a lone surrogate escape (a case on purpose) is refused by the reader.</summary>
    private static string Unescape(string raw)
    {
        var sb = new StringBuilder();
        for (var i = 1; i < raw.Length - 1; i++)
        {
            var c = raw[i];
            if (c != '\\') { sb.Append(c); continue; }
            var n = raw[++i];
            switch (n)
            {
                case 'u': sb.Append((char)Convert.ToInt32(raw.Substring(i + 1, 4), 16)); i += 4; break;
                case 'n': sb.Append('\n'); break;
                case 'r': sb.Append('\r'); break;
                case 't': sb.Append('\t'); break;
                case 'b': sb.Append('\b'); break;
                case 'f': sb.Append('\f'); break;
                default: sb.Append(n); break; // \\ \" \/
            }
        }
        return sb.ToString();
    }

    private static string? Str(JsonElement e) => e.ValueKind == JsonValueKind.Null ? null : Unescape(e.GetRawText());

    public static IEnumerable<object[]> AttributeCases() =>
        Fixture.RootElement.GetProperty("attributes").EnumerateArray().Select(c => new object[] { c.GetProperty("name").GetString()! });

    public static IEnumerable<object[]> GeometryCases() =>
        Fixture.RootElement.GetProperty("geometry").EnumerateArray().Select(c => new object[] { c.GetProperty("name").GetString()! });

    private static JsonElement Case(string array, string name) =>
        Fixture.RootElement.GetProperty(array).EnumerateArray().Single(c => c.GetProperty("name").GetString() == name);

    [Fact]
    public void The_fixture_is_the_version_this_code_follows_and_is_large_enough_to_mean_something()
    {
        Assert.Equal(RowHash.Spec, Fixture.RootElement.GetProperty("hashSpec").GetInt32());
        Assert.True(Fixture.RootElement.GetProperty("attributes").GetArrayLength() >= 70);
        Assert.True(Fixture.RootElement.GetProperty("geometry").GetArrayLength() >= 35);
    }

    [Fact]
    public void The_copy_beside_the_tests_is_the_servers_file_when_the_repository_has_it()
    {
        // Walk up to the repository root; the check is skipped when this runs outside a full checkout.
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "packages", "shared-types", "fixtures", "row-hash-v2.json"))) dir = dir.Parent;
        if (dir is null) return;
        var server = File.ReadAllText(Path.Combine(dir.FullName, "packages", "shared-types", "fixtures", "row-hash-v2.json"));
        var mine = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Fixtures", "row-hash-v2.json"));
        Assert.Equal(server, mine);
    }

    [Theory]
    [MemberData(nameof(AttributeCases))]
    public void An_attribute_case_gives_the_servers_bytes_and_hash(string name)
    {
        var c = Case("attributes", name);
        var fields = c.GetProperty("fields").EnumerateArray()
            .Select(f => new HashedField(Unescape(f.GetProperty("name").GetRawText()), Enum.Parse<HashKind>(f.GetProperty("kind").GetString()!, ignoreCase: true)))
            .ToList();
        var cells = new Dictionary<string, RawCell?>();
        foreach (var p in c.GetProperty("portal").EnumerateObject())
        {
            var key = Unescape("\"" + p.Name.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"");
            if (p.Value.ValueKind == JsonValueKind.Null) { cells[key] = null; continue; }
            var pair = p.Value.EnumerateArray().ToArray();
            cells[key] = new RawCell(Str(pair[0]), Str(pair[1]));
        }
        var h = RowHash.HashAttributes(fields, cells);
        Assert.Equal(c.GetProperty("streamHex").GetString(), RowHash.Hex(h.Stream));
        Assert.Equal(c.GetProperty("attr").GetString(), h.Attr);
        Assert.Equal(c.GetProperty("unfitFields").EnumerateArray().Select(x => Unescape(x.GetRawText())).ToArray(), h.UnfitFields.ToArray());
    }

    private static Grid FixtureGrid()
    {
        var g = Fixture.RootElement.GetProperty("grid");
        double Bits(string k) => BitConverter.Int64BitsToDouble(Convert.ToInt64(g.GetProperty(k).GetString(), 16));
        return new Grid(Bits("xminBits"), Bits("yminBits"), Bits("resolutionBits"));
    }

    [Fact]
    public void The_grid_bits_are_the_numbers_the_fixture_prints()
    {
        var g = Fixture.RootElement.GetProperty("grid");
        var grid = FixtureGrid();
        Assert.Equal(g.GetProperty("xmin").GetDouble(), grid.Xmin);
        Assert.Equal(g.GetProperty("ymin").GetDouble(), grid.Ymin);
        Assert.Equal(g.GetProperty("resolution").GetDouble(), grid.Resolution);
    }

    [Theory]
    [MemberData(nameof(GeometryCases))]
    public void A_geometry_case_gives_the_servers_bytes_and_hash(string name)
    {
        var c = Case("geometry", name);
        var wkbHex = c.GetProperty("wkbHex");
        byte[]? wkb = wkbHex.ValueKind == JsonValueKind.Null ? null : Convert.FromHexString(wkbHex.GetString()!);
        var r = RowHash.HashGeometry(wkb, FixtureGrid(), c.GetProperty("hasGeometry").GetBoolean(), allowZM: true);
        Assert.Equal(c.GetProperty("geom").GetString(), r.Geom);
        var stream = c.GetProperty("streamHex");
        if (stream.ValueKind == JsonValueKind.Null) Assert.Null(r.Stream);
        else Assert.Equal(stream.GetString(), RowHash.Hex(r.Stream!));
    }

    [Fact]
    public void The_cases_that_must_agree_agree_and_the_cases_that_must_differ_differ()
    {
        foreach (var c in Fixture.RootElement.GetProperty("geometry").EnumerateArray())
        {
            var geomOf = (string n) => Case("geometry", n).GetProperty("geom").GetString()!;
            if (c.TryGetProperty("sameAs", out var same)) Assert.Equal(geomOf(same.GetString()!), c.GetProperty("geom").GetString());
            if (c.TryGetProperty("differsFrom", out var diff)) Assert.NotEqual(geomOf(diff.GetString()!), c.GetProperty("geom").GetString());
        }
    }
}

public class RowHashRulesTests
{
    private static string Attr(HashKind kind, string? jsonType, string? text) =>
        RowHash.HashAttributes(new[] { new HashedField("v", kind) }, new Dictionary<string, RawCell?> { ["v"] = jsonType is null ? null : new RawCell(jsonType, text) }).Attr;

    [Fact]
    public void Empty_text_and_no_value_are_the_same_and_a_space_less_blank_is_text()
    {
        var none = Attr(HashKind.Text, "null", null);
        Assert.Equal(none, Attr(HashKind.Text, "string", ""));
        Assert.Equal(none, Attr(HashKind.Text, null, null));
        Assert.Equal(none, Attr(HashKind.Text, "string", "   \t\n"));
        Assert.NotEqual(none, Attr(HashKind.Text, "string", "0"));
    }

    [Fact]
    public void White_space_follows_javascript_not_dotnet()
    {
        var none = Attr(HashKind.Text, "null", null);
        Assert.Equal(none, Attr(HashKind.Text, "string", "\ufeff"));      // .NET does not call it white space
        Assert.NotEqual(none, Attr(HashKind.Text, "string", "\u0085"));   // .NET does
        Assert.NotEqual(none, Attr(HashKind.Text, "string", "\u001c"));   // .NET does
        Assert.True(char.IsWhiteSpace('\u0085') && !RowHash.IsBlankText("\u0085"));
        Assert.True(!char.IsWhiteSpace('\ufeff') && RowHash.IsBlankText("\ufeff"));
    }

    [Fact]
    public void Accented_letters_in_the_two_unicode_forms_are_different_text_and_never_normalized()
    {
        var nfc = Attr(HashKind.Text, "string", "\u00e9");
        var nfd = Attr(HashKind.Text, "string", "e\u0301");
        Assert.NotEqual(nfc, nfd);
        Assert.Equal(nfc, Attr(HashKind.Text, "string", "é".Normalize(System.Text.NormalizationForm.FormC)));
    }

    [Fact]
    public void A_double_is_read_from_its_text_the_same_whatever_the_culture_of_the_machine()
    {
        var before = System.Globalization.CultureInfo.CurrentCulture;
        try
        {
            var inv = Attr(HashKind.Double, "number", "1234567.89");
            System.Globalization.CultureInfo.CurrentCulture = new System.Globalization.CultureInfo("de-DE");
            Assert.Equal(inv, Attr(HashKind.Double, "number", "1234567.89"));
            System.Globalization.CultureInfo.CurrentCulture = new System.Globalization.CultureInfo("fr-FR");
            Assert.Equal(inv, Attr(HashKind.Double, "number", "1234567.89"));
        }
        finally { System.Globalization.CultureInfo.CurrentCulture = before; }
    }

    [Fact]
    public void A_double_and_its_shortest_text_make_the_same_bytes_as_a_float_widened_to_double()
    {
        Assert.Equal(Attr(HashKind.Double, "number", "0.1"), Attr(HashKind.Double, "number", "1e-1"));
        Assert.NotEqual(Attr(HashKind.Double, "number", "0.1"), Attr(HashKind.Double, "number", "0.10000000149011612"));
        Assert.Equal(Attr(HashKind.Double, "number", "0"), Attr(HashKind.Double, "number", "-0"));
    }

    [Fact]
    public void A_row_that_does_not_fit_has_no_hash_to_compare_and_two_of_them_never_match()
    {
        var bad = Attr(HashKind.Int, "number", "2.5");
        Assert.Equal(RowHashes.Unfit, bad);
        Assert.False(RowHashes.Comparable(bad));
        Assert.False(RowHashes.Matches(bad, bad));
        Assert.False(RowHashes.Matches(RowHashes.Refused, RowHashes.Refused));
        Assert.False(RowHashes.Matches("", ""));
        var ok = Attr(HashKind.Int, "number", "7");
        Assert.True(RowHashes.Matches(ok, ok));
        Assert.False(RowHashes.Matches(ok, bad));
    }

    [Fact]
    public void A_shape_with_curves_or_off_the_grid_is_refused_and_so_cannot_match()
    {
        var grid = new Grid(-400, -400, 8.98315284119521e-9);
        var curve = new byte[] { 1, 8, 0, 0, 0, 0, 0, 0, 0 };
        var r = RowHash.HashGeometry(curve, grid);
        Assert.Equal(RowHashes.Refused, r.Geom);
        Assert.False(RowHashes.Matches(r.Geom, r.Geom));
        Assert.Equal(RowHashes.Refused, RowHash.HashGeometry(new byte[] { 1 }, grid).Geom); // truncated: not a shape
        Assert.Equal(RowHashes.Refused, RowHash.HashGeometry(curve, null).Geom);
    }

    [Fact]
    public void A_layer_with_no_shapes_says_none_and_a_feature_with_no_shape_says_null()
    {
        Assert.Equal("none", RowHash.HashGeometry(null, null, hasGeometry: false).Geom);
        Assert.Equal("null", RowHash.HashGeometry(null, new Grid(0, 0, 1)).Geom);
        Assert.True(RowHashes.Comparable("none"));
        Assert.True(RowHashes.Matches("null", "null"));
    }

    [Fact]
    public void Fields_are_hashed_by_utf16_code_unit_not_by_culture()
    {
        var fields = new[] { new HashedField("é", HashKind.Text), new HashedField("a", HashKind.Text), new HashedField("B", HashKind.Text), new HashedField("_x", HashKind.Text) };
        var cells = new Dictionary<string, RawCell?> { ["é"] = new("string", "4"), ["a"] = new("string", "3"), ["_x"] = new("string", "2"), ["B"] = new("string", "1") };
        var r1 = RowHash.HashAttributes(fields, cells);
        var r2 = RowHash.HashAttributes(fields.Reverse(), cells);
        Assert.Equal(r1.Attr, r2.Attr);
        // B (0x42), _ (0x5F), a (0x61), é (0xE9): the values in that order are 1, 2, 3, 4.
        Assert.Contains("0000000131", RowHash.Hex(r1.Stream));
        Assert.StartsWith("010000000131" + "010000000132" + "010000000133" + "010000000134", RowHash.Hex(r1.Stream).Replace("0100000001", "0100000001"));
    }
}
