// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;

namespace GratisGIS.Client.Tests;

/// <summary>
/// The step from a value as Pro reads it to the form that is hashed. Every expected byte string is written out by hand
/// (worked out apart from this code, with an independent calendar and IEEE encoder), not produced by the code under test.
/// </summary>
public class SourceValueAdapterTests
{
    private static readonly TimeZoneInfo La = TimeZoneInfo.FindSystemTimeZoneById("America/Los_Angeles");
    private static readonly TimeZoneInfo Tokyo = TimeZoneInfo.FindSystemTimeZoneById("Asia/Tokyo");
    private static readonly TimeZoneInfo Havana = TimeZoneInfo.FindSystemTimeZoneById("America/Havana");

    private static SourceValueAdapter Adapter(TimeZoneInfo? zone = null, GapChoice gap = GapChoice.Stop, OverlapChoice over = OverlapChoice.Stop) =>
        new(zone is null ? null : new OffsetWriter(zone, gap, over));

    /// <summary>The stream of a one field row ("v"), as hex, or the word unfit, or "cannot hash: reason" when the adapter gives up.</summary>
    private static string Stream(HashKind kind, object? value, SourceValueAdapter? a = null)
    {
        a ??= Adapter(La);
        var cell = a.Adapt(kind, value, "7");
        if (cell.Failed) return "cannot hash: " + cell.CannotHash;
        var h = RowHash.HashAttributes(new[] { new HashedField("v", kind) }, new Dictionary<string, RawCell?> { ["v"] = cell.Cell });
        return h.Attr == RowHashes.Unfit ? "unfit" : RowHash.Hex(h.Stream);
    }

    // ---- 64-bit integers, and a double field

    [Fact]
    public void A_64_bit_integer_past_2_53_is_written_exactly_as_an_int()
    {
        Assert.Equal("020020000000000001", Stream(HashKind.Int, 9007199254740993L));
        Assert.Equal("027fffffffffffffff", Stream(HashKind.Int, long.MaxValue));
        Assert.Equal("028000000000000000", Stream(HashKind.Int, long.MinValue));
        Assert.Equal("02ffffffffffffffff", Stream(HashKind.Int, -1L));
    }

    [Fact]
    public void A_whole_number_past_2_53_in_a_double_field_is_unfit_and_2_53_itself_is_not()
    {
        Assert.Equal("unfit", Stream(HashKind.Double, 9007199254740993L));
        Assert.Equal("unfit", Stream(HashKind.Double, 1e21));
        Assert.Equal("unfit", Stream(HashKind.Double, long.MaxValue));
        Assert.Equal("034340000000000000", Stream(HashKind.Double, 9007199254740992L));
        Assert.Equal("034340000000000000", Stream(HashKind.Double, 9007199254740992.0));
    }

    [Fact]
    public void An_integer_in_a_double_field_is_the_bytes_of_the_double()
    {
        Assert.Equal("03401c000000000000", Stream(HashKind.Double, 7));
        Assert.Equal("03401c000000000000", Stream(HashKind.Double, (short)7));
        Assert.Equal("03401c000000000000", Stream(HashKind.Double, 7.0));
    }

    // ---- floats and doubles

    [Fact]
    public void A_float_is_widened_to_the_double_it_is_not_the_double_of_its_printed_text()
    {
        Assert.Equal("033fb99999a0000000", Stream(HashKind.Double, 0.1f));   // 0.10000000149011612
        Assert.Equal("033fb999999999999a", Stream(HashKind.Double, 0.1));    // 0.1
        Assert.NotEqual(Stream(HashKind.Double, 0.1f), Stream(HashKind.Double, 0.1));
    }

    [Fact]
    public void A_double_that_is_not_a_number_or_not_finite_is_unfit()
    {
        Assert.Equal("unfit", Stream(HashKind.Double, double.NaN));
        Assert.Equal("unfit", Stream(HashKind.Double, double.PositiveInfinity));
        Assert.Equal("unfit", Stream(HashKind.Double, float.NegativeInfinity));
    }

    [Fact]
    public void A_fraction_in_an_int_field_is_unfit()
    {
        Assert.Equal("unfit", Stream(HashKind.Int, 2.5));
        Assert.Equal("unfit", Stream(HashKind.Int, "5"));
    }

    // ---- dates and the layer's time zone

    [Fact]
    public void A_date_with_no_zone_is_read_in_the_layers_zone_and_a_utc_date_is_left_alone()
    {
        // 2026-06-01 12:00 in Los Angeles is 19:00 UTC: 1780340400000 ms.
        Assert.Equal("050000019e848e9f80", Stream(HashKind.DateTime, new DateTime(2026, 6, 1, 12, 0, 0, DateTimeKind.Unspecified)));
        // The same instant given as UTC does not depend on the zone chosen.
        Assert.Equal("050000019e848e9f80", Stream(HashKind.DateTime, new DateTime(2026, 6, 1, 19, 0, 0, DateTimeKind.Utc)));
        Assert.Equal("050000019e848e9f80", Stream(HashKind.DateTime, new DateTime(2026, 6, 1, 19, 0, 0, DateTimeKind.Utc), Adapter(Tokyo)));
        // The same wall time in Tokyo is a different instant (UTC+9 gives 03:00 UTC), and is not equal.
        Assert.NotEqual("050000019e848e9f80", Stream(HashKind.DateTime, new DateTime(2026, 6, 1, 12, 0, 0, DateTimeKind.Unspecified), Adapter(Tokyo)));
    }

    [Fact]
    public void A_date_with_the_offset_kind_keeps_the_offset_it_was_read_with()
    {
        // 12:00 at -07:00: the instant as above, then the offset -420 minutes (fe5c).
        Assert.Equal("080000019e848e9f80fe5c", Stream(HashKind.OffsetDateTime, new DateTime(2026, 6, 1, 12, 0, 0, DateTimeKind.Unspecified)));
        // A timestamp with offset keeps its own offset: 12:00 at +05:30 is 06:30 UTC and 330 minutes (014a).
        Assert.Equal("080000019e81dffa40014a", Stream(HashKind.OffsetDateTime, new DateTimeOffset(2026, 6, 1, 12, 0, 0, TimeSpan.FromMinutes(330))));
        Assert.Equal("050000019e81dffa40", Stream(HashKind.DateTime, new DateTimeOffset(2026, 6, 1, 12, 0, 0, TimeSpan.FromMinutes(330))));
    }

    [Fact]
    public void Across_a_clock_change_the_wall_time_before_and_after_get_the_offsets_in_force()
    {
        // 2026-03-08 in Los Angeles: the clock moves from 02:00 to 03:00.
        Assert.Equal("050000019cccc839c0", Stream(HashKind.DateTime, new DateTime(2026, 3, 8, 1, 30, 0)));  // -08:00, 09:30 UTC
        Assert.Equal("050000019cccff2840", Stream(HashKind.DateTime, new DateTime(2026, 3, 8, 3, 30, 0)));  // -07:00, 10:30 UTC
    }

    [Fact]
    public void A_time_that_does_not_exist_or_happens_twice_stops_unless_the_person_chose_how_to_read_it()
    {
        Assert.StartsWith("cannot hash:", Stream(HashKind.DateTime, new DateTime(2026, 3, 8, 2, 30, 0)));       // gap
        Assert.StartsWith("cannot hash:", Stream(HashKind.DateTime, new DateTime(2026, 11, 1, 1, 30, 0)));      // overlap
        // Chosen: the gap is read with the offset before the jump (-08:00): 10:30 UTC, the same instant as 03:30 at -07:00.
        Assert.Equal("050000019cccff2840", Stream(HashKind.DateTime, new DateTime(2026, 3, 8, 2, 30, 0), Adapter(La, gap: GapChoice.AfterGap)));
        // The overlap: first is -07:00 (08:30 UTC), second is -08:00 (09:30 UTC).
        Assert.Equal("05000001a1963ad340", Stream(HashKind.DateTime, new DateTime(2026, 11, 1, 1, 30, 0), Adapter(La, over: OverlapChoice.First)));
        Assert.Equal("05000001a19671c1c0", Stream(HashKind.DateTime, new DateTime(2026, 11, 1, 1, 30, 0), Adapter(La, over: OverlapChoice.Second)));
    }

    [Fact]
    public void A_date_of_unknown_kind_or_with_no_zone_chosen_cannot_be_hashed_and_nothing_is_guessed()
    {
        Assert.StartsWith("cannot hash:", Stream(HashKind.DateTime, new DateTime(2026, 6, 1, 12, 0, 0, DateTimeKind.Local)));
        Assert.StartsWith("cannot hash:", Stream(HashKind.DateTime, SourceTime.Unknown(new DateTime(2026, 6, 1, 12, 0, 0))));
        Assert.StartsWith("cannot hash:", Stream(HashKind.DateTime, new DateTime(2026, 6, 1, 12, 0, 0), Adapter(null)));
    }

    // ---- date only and time only

    [Fact]
    public void A_date_only_has_no_clock_and_never_goes_through_the_zone()
    {
        Assert.Equal("06323032362d31322d3234", Stream(HashKind.DateOnly, new DateOnly(2026, 12, 24)));
        // Havana moves its clocks at midnight, so 2026-03-08 00:00 does not exist there; a date is still that date.
        Assert.Equal("06323032362d30332d3038", Stream(HashKind.DateOnly, new DateTime(2026, 3, 8, 0, 0, 0), Adapter(Havana)));
        Assert.Equal("06323032362d30332d3038", Stream(HashKind.DateOnly, new DateTime(2026, 3, 8, 0, 0, 0)));
    }

    [Fact]
    public void A_time_only_is_written_to_the_millisecond_and_never_carries_into_the_next_second()
    {
        Assert.Equal("0730393a30353a30372e313030", Stream(HashKind.TimeOnly, new TimeOnly(9, 5, 7, 100)));
        // 09:05:07.9996: rounds up to .1000 and is held at .999.
        Assert.Equal("0730393a30353a30372e393939", Stream(HashKind.TimeOnly, new TimeOnly(9, 5, 7).Add(TimeSpan.FromTicks(9996_000))));
    }

    // ---- GUIDs

    [Fact]
    public void A_guid_is_lower_case_text_with_no_braces_however_it_arrives()
    {
        const string hex = "0936663162366135322d306333642d346131652d396137372d316632653364346335623661";
        Assert.Equal(hex, Stream(HashKind.Guid, new Guid("6f1b6a52-0c3d-4a1e-9a77-1f2e3d4c5b6a")));
        Assert.Equal(hex, Stream(HashKind.Guid, "{6F1B6A52-0C3D-4A1E-9A77-1F2E3D4C5B6A}"));
        Assert.Equal(hex, Stream(HashKind.Guid, "6F1B6A52-0C3D-4A1E-9A77-1F2E3D4C5B6A"));
        Assert.Equal("unfit", Stream(HashKind.Guid, "not-a-guid"));
    }

    // ---- text, and what the check leaves out on purpose

    [Fact]
    public void Blank_text_is_no_value_and_is_counted_while_padded_text_is_text()
    {
        var a = Adapter(La);
        var none = Stream(HashKind.Text, null, a);
        Assert.Equal(none, Stream(HashKind.Text, "", a));
        Assert.Equal(none, Stream(HashKind.Text, "  \t", a));
        Assert.Equal(none, Stream(HashKind.Text, "\ufeff", a));
        Assert.NotEqual(none, Stream(HashKind.Text, "ab   ", a));
        Assert.Equal(3, a.Notes.BlankTextAsNull);
        Assert.Contains(a.Notes.Lines(), l => l.StartsWith("3 text value(s) were empty or only spaces"));
    }

    [Fact]
    public void Times_finer_than_a_millisecond_are_kept_to_the_millisecond_and_counted()
    {
        var a = Adapter(La);
        Stream(HashKind.DateTime, new DateTime(2026, 6, 1, 12, 0, 0).AddTicks(5), a);
        Stream(HashKind.TimeOnly, new TimeOnly(9, 5, 7).Add(TimeSpan.FromTicks(5)), a);
        Stream(HashKind.DateTime, new DateTimeOffset(2026, 6, 1, 12, 0, 0, TimeSpan.Zero).AddTicks(5), a);
        Stream(HashKind.DateTime, new DateTime(2026, 6, 1, 12, 0, 0), a); // whole millisecond: not counted
        Assert.Equal(3, a.Notes.FinerThanMillisecond);
        Assert.Contains(a.Notes.Lines(), l => l.StartsWith("3 time(s) were finer than a millisecond"));
        Assert.Empty(Adapter(La).Notes.Lines());
    }

    [Fact]
    public void A_type_the_portal_cannot_hold_cannot_be_hashed()
    {
        Assert.StartsWith("cannot hash:", Stream(HashKind.Text, new object()));
    }
}

public class VerifyCoreTests
{
    private static string H(string x) => new string(x[0], 64);

    private static RowHashPair R(string id, string attr, string geom = "none") => new(id, attr, geom);

    [Fact]
    public void Two_lists_of_unfit_rows_give_zero_matches()
    {
        var src = Enumerable.Range(1, 5).Select(i => R("id" + i, RowHashes.Unfit, RowHashes.Refused)).ToArray();
        var por = Enumerable.Range(1, 5).Select(i => R("id" + i, RowHashes.Unfit, RowHashes.Refused)).ToArray();
        var rep = RowComparison.Compare(src, por);
        Assert.Equal(0, rep.Matched);
        Assert.Equal(5, rep.CannotCompare.Count);
        Assert.False(rep.AllMatch);
        Assert.Contains(rep.Lines(), l => l.Contains("cannot be compared"));
    }

    [Fact]
    public void Two_lists_where_the_shape_was_refused_never_count_as_matching_even_when_the_values_match()
    {
        var rep = RowComparison.Compare(new[] { R("a", H("1"), RowHashes.Refused) }, new[] { R("a", H("1"), RowHashes.Refused) });
        Assert.Equal(0, rep.Matched);
        Assert.Equal(new[] { "a" }, rep.ShapeToCheck);
        Assert.False(rep.AllMatch);
    }

    [Fact]
    public void Equal_lists_match_whatever_order_the_rows_come_in_and_however_the_id_is_written()
    {
        var src = new[] { R("{AAAA}", H("1"), H("a")), R("bbbb", H("2"), H("b")), R("cccc", H("3"), "null") };
        var por = new[] { R("cccc", H("3"), "null"), R("AAAA", H("1"), H("a")), R("{BBBB}", H("2"), H("b")) };
        var rep = RowComparison.Compare(src, por);
        Assert.Equal(3, rep.Matched);
        Assert.True(rep.AllMatch);
        Assert.Equal("3 of 3 rows match.", rep.Lines()[0]);
    }

    [Fact]
    public void Missing_extra_and_differing_rows_are_listed_by_id()
    {
        var src = new[] { R("a", H("1")), R("b", H("2")), R("c", H("3")) };
        var por = new[] { R("a", H("1")), R("b", H("9")), R("d", H("4")) };
        var rep = RowComparison.Compare(src, por);
        Assert.Equal(1, rep.Matched);
        Assert.Equal(new[] { "b" }, rep.Differing);
        Assert.Equal(new[] { "c" }, rep.MissingOnPortal);
        Assert.Equal(new[] { "d" }, rep.ExtraOnPortal);
        Assert.False(rep.AllMatch);
    }

    [Fact]
    public void A_row_whose_values_do_not_fit_on_one_side_is_cannot_compare_not_differing_and_not_matching()
    {
        var rep = RowComparison.Compare(new[] { R("a", RowHashes.Unfit) }, new[] { R("a", H("1")) });
        Assert.Equal(0, rep.Matched);
        Assert.Empty(rep.Differing);
        Assert.Equal(new[] { "a" }, rep.CannotCompare);
    }

    [Fact]
    public void Matching_values_with_different_shape_hashes_wait_for_the_vertex_check_and_are_not_counted()
    {
        var rep = RowComparison.Compare(new[] { R("a", H("1"), H("a")) }, new[] { R("a", H("1"), H("b")) });
        Assert.Equal(0, rep.Matched);
        Assert.Equal(new[] { "a" }, rep.ShapeToCheck);
    }

    [Fact]
    public void A_layer_with_true_curves_cannot_be_compared_until_it_is_known_that_the_export_keeps_them()
    {
        var rows = new[] { R("a", H("1"), H("a")) };
        var rep = RowComparison.Compare(rows, rows, layerHasTrueCurves: true);
        Assert.Equal(0, rep.Matched);
        Assert.Equal(new[] { "a" }, rep.CannotCompare);
    }

    [Fact]
    public void An_id_that_appears_twice_on_one_side_stops_the_comparison()
    {
        var ex = Assert.Throws<InvalidOperationException>(() => RowComparison.Compare(new[] { R("a", H("1")), R("{A}", H("1")) }, new[] { R("a", H("1")) }));
        Assert.Contains("twice", ex.Message);
    }

    [Fact]
    public void What_the_check_leaves_out_on_purpose_is_in_the_report()
    {
        var notes = new AdaptNotes();
        var rep = RowComparison.Compare(new[] { R("a", H("1")) }, new[] { R("a", H("1")) }, ignoredByDesign: new[] { "2 text value(s) were empty or only spaces. x", "1 time(s) were finer than a millisecond. y" });
        var lines = rep.Lines();
        Assert.Contains(lines, l => l.StartsWith("2 text value(s) were empty"));
        Assert.Contains(lines, l => l.StartsWith("1 time(s) were finer"));
        Assert.Empty(notes.Lines());
    }

    // ---- the hasher on its own: Z and M, and an empty ring

    private static readonly Grid Grid = new(-400, -400, 8.98315284119521e-9);

    private static byte[] PointZ(uint type)
    {
        var b = new List<byte> { 1 };
        b.AddRange(BitConverter.GetBytes(type));
        b.AddRange(BitConverter.GetBytes(-400 + 31_500_000_000 * 8.98315284119521e-9));
        b.AddRange(BitConverter.GetBytes(-400 + 48_200_000_000 * 8.98315284119521e-9));
        b.AddRange(BitConverter.GetBytes(12.5));
        return b.ToArray();
    }

    [Fact]
    public void A_source_shape_with_z_or_m_is_refused_when_the_caller_checks_a_copy_and_is_hashed_otherwise()
    {
        var withZ = PointZ(1001);
        Assert.Equal(RowHashes.Refused, RowHash.HashGeometry(withZ, Grid, allowZM: false).Geom);
        Assert.True(RowHashes.Comparable(RowHash.HashGeometry(withZ, Grid).Geom));  // the server's rule: Z is read past
        Assert.Equal(RowHashes.Refused, RowHash.HashGeometry(PointZ(2001), Grid, allowZM: false).Geom);
        Assert.Equal(RowHashes.Refused, RowHash.HashGeometry(PointZ(0x80000001u), Grid, allowZM: false).Geom);
    }

    [Fact]
    public void A_polygon_with_an_empty_ring_gives_the_servers_hash_and_does_not_throw()
    {
        // 03 (polygon), one ring (00000001), with no vertices (00000000), hashed as the server does: f5775f46...
        var wkb = new byte[] { 1, 3, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0 };
        var r = RowHash.HashGeometry(wkb, Grid);
        Assert.Equal("03000000010000000000", RowHash.Hex(r.Stream!));
        Assert.Equal("f5775f467cf23e10aed653adbfe5b1c1229a44ab8f25d74bf5eefc83c99ebdcd", r.Geom);
    }
}
