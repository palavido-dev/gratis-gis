// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Buffers.Binary;
using System.Numerics;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace GratisGIS.Client.Move;

/// <summary>
/// Row hashes, version 2 of the row hash spec (plan/arcgis-pro-addin/row-hash-spec.md), the same bytes as the
/// server's row-hash.ts. A move checks its copy by hashing each row on the portal and again on this side, then
/// comparing the two lists, so nothing here may lean on a culture or a default: numbers are written as bytes,
/// text as UTF-8, dates as whole milliseconds and coordinates as grid integers. The shared fixture
/// (packages/shared-types/fixtures/row-hash-v2.json, copied beside the tests) is read by both sides.
///
/// A value that does not fit its kind makes the whole row "unfit", and a shape that cannot be hashed is
/// "refused". Neither can ever match: see <see cref="RowHashes.Comparable"/>.
/// </summary>
public enum HashKind
{
    Text = 0x01,
    Int = 0x02,
    Double = 0x03,
    DateTime = 0x05,
    DateOnly = 0x06,
    TimeOnly = 0x07,
    OffsetDateTime = 0x08,
    Guid = 0x09,
}

/// <summary>
/// One stored value as the server's page query reads it: the jsonb type word (string, number, boolean, null,
/// array, object) and the text of the scalar. A key the row does not carry is a null <see cref="RawCell"/>.
/// </summary>
public readonly record struct RawCell(string? JsonType, string? Text);

public sealed record EncodedCell(byte[] Bytes, bool Unfit);

public sealed record HashedField(string Name, HashKind Kind);

public sealed record AttrHash(string Attr, IReadOnlyList<string> UnfitFields, byte[] Stream);

public sealed record Grid(double Xmin, double Ymin, double Resolution);

public sealed record GeomHash(string Geom, byte[]? Stream);

public static class RowHashes
{
    public const string Unfit = "unfit";
    public const string Refused = "refused";

    /// <summary>
    /// True when a hash can be compared at all. A row with a value that does not fit, or a shape that was refused,
    /// has no hash to compare: the check says it cannot compare, never that the rows match.
    /// </summary>
    public static bool Comparable(string hash) => hash is not (Unfit or Refused or "") && hash.Length > 0;

    /// <summary>Equal and comparable. Two refused or unfit hashes are never a match, even though the words are equal.</summary>
    public static bool Matches(string a, string b) =>
        Comparable(a) && Comparable(b) && string.Equals(a, b, StringComparison.Ordinal);
}

public static class RowHash
{
    public const int Spec = 2;

    private static readonly EncodedCell NullCell = new(new byte[] { 0x00 }, false);
    private static readonly EncodedCell UnfitCell = new(new byte[] { 0xff }, true);

    // ============================================================================
    // Byte helpers
    // ============================================================================

    private static byte[] U32(uint n)
    {
        var b = new byte[4];
        BinaryPrimitives.WriteUInt32BigEndian(b, n);
        return b;
    }

    private static byte[] I64(long n)
    {
        var b = new byte[8];
        BinaryPrimitives.WriteInt64BigEndian(b, n);
        return b;
    }

    private static byte[] Concat(params byte[][] parts) => Concat((IEnumerable<byte[]>)parts);

    private static byte[] Concat(IEnumerable<byte[]> parts)
    {
        var list = parts.ToList();
        var all = new byte[list.Sum(p => p.Length)];
        var at = 0;
        foreach (var p in list) { Buffer.BlockCopy(p, 0, all, at, p.Length); at += p.Length; }
        return all;
    }

    private static string Sha256Hex(byte[] b) => Convert.ToHexString(SHA256.HashData(b)).ToLowerInvariant();

    public static string Hex(byte[] b) => Convert.ToHexString(b).ToLowerInvariant();

    private static readonly UTF8Encoding StrictUtf8 = new(false, true);

    // ============================================================================
    // Attribute values
    // ============================================================================

    /// <summary>
    /// The code points JavaScript's trim removes. The import turns a text value that is only these into null, so a
    /// hash must do the same on both sides. The set is spelled out because .NET's own idea of white space differs
    /// (it lacks U+FEFF and has U+0085 and the controls U+001C to U+001F).
    /// </summary>
    public static bool IsBlankText(string s)
    {
        foreach (var c in s)
        {
            var blank = (c >= '\u0009' && c <= '\u000d') || c == '\u0020' || c == '\u00a0' || c == '\u1680'
                || (c >= '\u2000' && c <= '\u200a') || c == '\u2028' || c == '\u2029' || c == '\u202f'
                || c == '\u205f' || c == '\u3000' || c == '\ufeff';
            if (!blank) return false;
        }
        return true;
    }

    private static bool HasLoneSurrogate(string s)
    {
        for (var i = 0; i < s.Length; i++)
        {
            var c = s[i];
            if (char.IsHighSurrogate(c))
            {
                if (i + 1 < s.Length && char.IsLowSurrogate(s[i + 1])) { i++; continue; }
                return true;
            }
            if (char.IsLowSurrogate(c)) return true;
        }
        return false;
    }

    private static readonly Regex IntRe = new(@"^-?[0-9]+\z", RegexOptions.CultureInvariant);
    private static readonly BigInteger MaxExact = BigInteger.Pow(2, 53);
    private static readonly BigInteger Int64Min = long.MinValue;
    private static readonly BigInteger Int64Max = long.MaxValue;

    private static long FloorDiv(long a, long b) => a / b - (a % b != 0 && ((a < 0) != (b < 0)) ? 1 : 0);

    /// <summary>Days since 1970-01-01 in the proleptic Gregorian calendar (Howard Hinnant's algorithm).</summary>
    private static long DaysFromCivil(int y, int m, int d)
    {
        long yy = m <= 2 ? y - 1 : y;
        var era = FloorDiv(yy, 400);
        var yoe = yy - era * 400;
        var doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
        var doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
        return era * 146097 + doe - 719468;
    }

    private static int DaysInMonth(int y, int m)
    {
        if (m == 2) return (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 ? 29 : 28;
        return m is 4 or 6 or 9 or 11 ? 30 : 31;
    }

    /// <summary>
    /// Milliseconds from the digits after the decimal point of a second. The import rounds a fraction of a second to
    /// the nearest millisecond, half up, and never carries into the next second (a value of .9996 is stored as .999).
    /// </summary>
    public static int FractionToMillis(string? digits)
    {
        if (string.IsNullOrEmpty(digits)) return 0;
        var first3 = (digits.Length >= 3 ? digits[..3] : digits.PadRight(3, '0'));
        var ms = int.Parse(first3, System.Globalization.CultureInfo.InvariantCulture);
        if (digits.Length > 3 && digits[3] >= '5') ms += 1;
        return Math.Min(999, ms);
    }

    private static readonly Regex DateTimeRe = new(
        @"^([0-9]{4})-([0-9]{2})-([0-9]{2})[T ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?(Z|[+-][0-9]{2}:?[0-9]{2})?\z",
        RegexOptions.CultureInvariant);

    /// <param name="UtcMs">The instant, whole milliseconds since 1970-01-01T00:00:00Z. Null when the text names no zone.</param>
    /// <param name="OffsetMinutes">The text's offset in minutes. Null when none was written.</param>
    public readonly record struct ParsedDateTime(long? UtcMs, int? OffsetMinutes);

    /// <summary>Reads the ISO text the portal stores. Null when it is not a date and time it can place.</summary>
    public static ParsedDateTime? ParseStoredDateTime(string text)
    {
        var m = DateTimeRe.Match(text);
        if (!m.Success) return null;
        int G(int i) => int.Parse(m.Groups[i].Value, System.Globalization.CultureInfo.InvariantCulture);
        var y = G(1); var mo = G(2); var d = G(3); var h = G(4); var mi = G(5);
        var s = m.Groups[6].Success ? G(6) : 0;
        if (mo < 1 || mo > 12 || d < 1 || d > DaysInMonth(y, mo)) return null;
        if (h > 23 || mi > 59 || s > 59) return null;
        var ms = FractionToMillis(m.Groups[7].Success ? m.Groups[7].Value : null);
        int? offsetMinutes = null;
        if (m.Groups[8].Success)
        {
            var zone = m.Groups[8].Value;
            if (zone == "Z") offsetMinutes = 0;
            else
            {
                var sign = zone.StartsWith('-') ? -1 : 1;
                var digits = zone[1..].Replace(":", "");
                var oh = int.Parse(digits[..2], System.Globalization.CultureInfo.InvariantCulture);
                var om = int.Parse(digits[2..4], System.Globalization.CultureInfo.InvariantCulture);
                if (oh > 23 || om > 59) return null;
                offsetMinutes = sign * (oh * 60 + om);
            }
        }
        var localMs = DaysFromCivil(y, mo, d) * 86_400_000L + ((h * 60L + mi) * 60 + s) * 1000 + ms;
        long? utc = offsetMinutes is null ? null : localMs - offsetMinutes.Value * 60_000L;
        return new ParsedDateTime(utc, offsetMinutes);
    }

    private static readonly Regex DateOnlyRe = new(@"^([0-9]{4})-([0-9]{2})-([0-9]{2})\z", RegexOptions.CultureInvariant);
    private static readonly Regex TimeOnlyRe = new(@"^([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?\z", RegexOptions.CultureInvariant);
    private static readonly Regex GuidRe = new(
        @"^\{?([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\}?\z", RegexOptions.CultureInvariant);

    private static byte[] Utf8(string s) => Encoding.UTF8.GetBytes(s);

    /// <summary>One value to its tag byte and value bytes, or the single byte 0xFF when it does not fit its kind.</summary>
    public static EncodedCell EncodeCell(HashKind kind, RawCell? cell)
    {
        if (cell is null) return NullCell;
        var jsonType = cell.Value.JsonType;
        var raw = cell.Value.Text;
        if (jsonType is null || jsonType == "null" || raw is null) return NullCell;
        // The import turns blank text into null, so a blank value that is somehow stored reads as null too.
        if (jsonType == "string" && IsBlankText(raw) && kind is HashKind.Text or HashKind.TimeOnly or HashKind.Guid)
            return NullCell;
        var tag = (byte)kind;
        switch (kind)
        {
            case HashKind.Text:
            {
                if (jsonType != "string") return UnfitCell;
                if (HasLoneSurrogate(raw) || raw.Contains('\u0000')) return UnfitCell;
                var body = StrictUtf8.GetBytes(raw);
                return new EncodedCell(Concat(new[] { tag }, U32((uint)body.Length), body), false);
            }
            case HashKind.Int:
            {
                if (jsonType != "number" || !IntRe.IsMatch(raw)) return UnfitCell;
                var v = BigInteger.Parse(raw, System.Globalization.CultureInfo.InvariantCulture);
                if (v < Int64Min || v > Int64Max) return UnfitCell;
                return new EncodedCell(Concat(new[] { tag }, I64((long)v)), false);
            }
            case HashKind.Double:
            {
                if (jsonType != "number") return UnfitCell;
                // A whole number past 2^53 cannot be told from its neighbours once it is a double, and the stored
                // digits of a real double that large are the shortest text that reads back to it, not its exact
                // value. So none of them can be compared.
                if (IntRe.IsMatch(raw))
                {
                    var big = BigInteger.Parse(raw, System.Globalization.CultureInfo.InvariantCulture);
                    if (big > MaxExact || big < -MaxExact) return UnfitCell;
                }
                if (!double.TryParse(raw, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var n)
                    || !double.IsFinite(n)) return UnfitCell;
                var b = new byte[8];
                // Negative zero is written as positive zero.
                BinaryPrimitives.WriteInt64BigEndian(b, BitConverter.DoubleToInt64Bits(n == 0 ? 0.0 : n));
                return new EncodedCell(Concat(new[] { tag }, b), false);
            }
            case HashKind.DateTime:
            case HashKind.OffsetDateTime:
            {
                if (jsonType != "string") return UnfitCell;
                var p = ParseStoredDateTime(raw);
                // A time with no zone is a different moment to every reader: it never fits.
                if (p is null || p.Value.UtcMs is null || p.Value.OffsetMinutes is null) return UnfitCell;
                if (kind == HashKind.DateTime) return new EncodedCell(Concat(new[] { tag }, I64(p.Value.UtcMs.Value)), false);
                var off = new byte[2];
                BinaryPrimitives.WriteInt16BigEndian(off, (short)p.Value.OffsetMinutes.Value);
                return new EncodedCell(Concat(new[] { tag }, I64(p.Value.UtcMs.Value), off), false);
            }
            case HashKind.DateOnly:
            {
                if (jsonType != "string") return UnfitCell;
                var m = DateOnlyRe.Match(raw);
                if (!m.Success) return UnfitCell;
                var y = int.Parse(m.Groups[1].Value, System.Globalization.CultureInfo.InvariantCulture);
                var mo = int.Parse(m.Groups[2].Value, System.Globalization.CultureInfo.InvariantCulture);
                var d = int.Parse(m.Groups[3].Value, System.Globalization.CultureInfo.InvariantCulture);
                if (mo < 1 || mo > 12 || d < 1 || d > DaysInMonth(y, mo)) return UnfitCell;
                return new EncodedCell(Concat(new[] { tag }, Utf8(raw)), false);
            }
            case HashKind.TimeOnly:
            {
                if (jsonType != "string") return UnfitCell;
                var m = TimeOnlyRe.Match(raw);
                if (!m.Success) return UnfitCell;
                var h = int.Parse(m.Groups[1].Value, System.Globalization.CultureInfo.InvariantCulture);
                var mi = int.Parse(m.Groups[2].Value, System.Globalization.CultureInfo.InvariantCulture);
                var s = m.Groups[3].Success ? int.Parse(m.Groups[3].Value, System.Globalization.CultureInfo.InvariantCulture) : 0;
                if (h > 23 || mi > 59 || s > 59) return UnfitCell;
                var frac = FractionToMillis(m.Groups[4].Success ? m.Groups[4].Value : null);
                var inv = System.Globalization.CultureInfo.InvariantCulture;
                var outText = $"{m.Groups[1].Value}:{m.Groups[2].Value}:{s.ToString("00", inv)}.{frac.ToString("000", inv)}";
                return new EncodedCell(Concat(new[] { tag }, Utf8(outText)), false);
            }
            case HashKind.Guid:
            {
                if (jsonType != "string") return UnfitCell;
                var m = GuidRe.Match(raw);
                if (!m.Success) return UnfitCell;
                return new EncodedCell(Concat(new[] { tag }, Utf8(m.Groups[1].Value.ToLowerInvariant())), false);
            }
            default:
                return UnfitCell;
        }
    }

    /// <summary>The attribute hash of one row. <paramref name="fields"/> are hashed in ascending UTF-16 code unit order of name.</summary>
    public static AttrHash HashAttributes(IEnumerable<HashedField> fields, IReadOnlyDictionary<string, RawCell?> cells)
    {
        return HashEncoded(fields.Select(f =>
        {
            RawCell? cell = cells.TryGetValue(f.Name, out var c) ? c : null;
            return (f.Name, EncodeCell(f.Kind, cell));
        }));
    }

    /// <summary>
    /// The attribute hash of one row from cells that are already encoded. A caller that could not turn a value into a hashable
    /// form passes <see cref="Unfit"/> for it, so the row is unfit and the field is named, never "no value".
    /// </summary>
    public static AttrHash HashEncoded(IEnumerable<(string Name, EncodedCell Cell)> cells)
    {
        var sorted = cells.OrderBy(f => f.Name, StringComparer.Ordinal).ToList();
        var parts = new List<byte[]>();
        var unfit = new List<string>();
        foreach (var (name, e) in sorted)
        {
            if (e.Unfit) unfit.Add(name);
            parts.Add(e.Bytes);
        }
        var stream = Concat(parts);
        return new AttrHash(unfit.Count > 0 ? RowHashes.Unfit : Sha256Hex(stream), unfit, stream);
    }

    /// <summary>The cell for a value that does not fit. A row with one is unfit and never matches.</summary>
    public static EncodedCell Unfit => UnfitCell;

    // ============================================================================
    // Geometry
    // ============================================================================

    private readonly record struct Vertex(double X, double Y);

    private sealed class ParsedGeom
    {
        public int Kind = 1;
        /// <summary>True when any part carried a Z or M ordinate. The hash drops them (spec section 6).</summary>
        public bool HasZOrM;
        public List<Vertex> Points = new();
        public List<List<Vertex>> Lines = new();
        public List<List<List<Vertex>>> Polygons = new();
    }

    private sealed class Reader
    {
        private int _pos;
        private readonly byte[] _buf;
        public Reader(byte[] buf) { _buf = buf; }
        public byte Byte() => _buf[_pos++];
        public uint U32(bool le)
        {
            var v = le ? BinaryPrimitives.ReadUInt32LittleEndian(_buf.AsSpan(_pos, 4)) : BinaryPrimitives.ReadUInt32BigEndian(_buf.AsSpan(_pos, 4));
            _pos += 4;
            return v;
        }
        public double F64(bool le)
        {
            var v = le ? BinaryPrimitives.ReadDoubleLittleEndian(_buf.AsSpan(_pos, 8)) : BinaryPrimitives.ReadDoubleBigEndian(_buf.AsSpan(_pos, 8));
            _pos += 8;
            return v;
        }
    }

    /// <summary>Reads well known binary. Null for a type with curves or a collection, which the hash refuses.</summary>
    private static ParsedGeom? ParseWkb(byte[] wkb)
    {
        try
        {
            var r = new Reader(wkb);
            var output = new ParsedGeom();
            var kindSet = false;

            bool ReadOne()
            {
                var le = r.Byte() == 1;
                var rawType = r.U32(le);
                // Extended (flag bits) and ISO (thousands) forms both mean Z or M when present.
                var flags = rawType & 0xf0000000u;
                var iso = (int)((rawType & 0x0fffffffu) / 1000);
                var hasZ = (flags & 0x80000000u) != 0 || iso == 1 || iso == 3;
                var hasM = (flags & 0x40000000u) != 0 || iso == 2 || iso == 3;
                var hasSrid = (flags & 0x20000000u) != 0;
                var type = (int)((rawType & 0x0fffffffu) % 1000);
                if (hasSrid) r.U32(le);
                var dims = 2 + (hasZ ? 1 : 0) + (hasM ? 1 : 0);
                if (hasZ || hasM) output.HasZOrM = true;
                Vertex ReadVertex()
                {
                    var x = r.F64(le);
                    var y = r.F64(le);
                    for (var i = 2; i < dims; i++) r.F64(le);
                    return new Vertex(x, y);
                }
                List<Vertex> ReadVertices()
                {
                    var n = r.U32(le);
                    var vs = new List<Vertex>();
                    for (uint i = 0; i < n; i++) vs.Add(ReadVertex());
                    return vs;
                }
                List<List<Vertex>> ReadPolygon()
                {
                    var n = r.U32(le);
                    var rings = new List<List<Vertex>>();
                    for (uint i = 0; i < n; i++) rings.Add(ReadVertices());
                    return rings;
                }
                bool Want(int k)
                {
                    if (kindSet && output.Kind != k) return false;
                    output.Kind = k;
                    kindSet = true;
                    return true;
                }
                switch (type)
                {
                    case 1:
                    {
                        if (!Want(1)) return false;
                        var v = ReadVertex();
                        // POINT EMPTY is written as NaN coordinates.
                        if (!double.IsNaN(v.X) || !double.IsNaN(v.Y)) output.Points.Add(v);
                        return true;
                    }
                    case 2:
                        if (!Want(2)) return false;
                        output.Lines.Add(ReadVertices());
                        return true;
                    case 3:
                        if (!Want(3)) return false;
                        output.Polygons.Add(ReadPolygon());
                        return true;
                    case 4:
                    case 5:
                    case 6:
                    {
                        if (!Want(type == 4 ? 1 : type == 5 ? 2 : 3)) return false;
                        var n = r.U32(le);
                        for (uint i = 0; i < n; i++)
                        {
                            var before = output.Kind;
                            if (!ReadOne() || output.Kind != before) return false;
                        }
                        return true;
                    }
                    default:
                        // Curves, collections, TIN and the rest.
                        return false;
                }
            }

            return ReadOne() ? output : null;
        }
        catch (Exception)
        {
            return null;
        }
    }

    private const double OffGridTolerance = 0.001;

    /// <summary>A vertex as grid integers, or null when it is off the grid or below its origin.</summary>
    private static (long X, long Y)? ToGrid(Vertex v, Grid g)
    {
        var fx = (v.X - g.Xmin) / g.Resolution;
        var fy = (v.Y - g.Ymin) / g.Resolution;
        if (!double.IsFinite(fx) || !double.IsFinite(fy)) return null;
        if (v.X < g.Xmin || v.Y < g.Ymin) return null;
        // Both sides read a value that is never negative here, so rounding ties away from zero is the same as
        // JavaScript's Math.round.
        var nx = Math.Round(fx, MidpointRounding.AwayFromZero);
        var ny = Math.Round(fy, MidpointRounding.AwayFromZero);
        if (Math.Abs(fx - nx) > OffGridTolerance || Math.Abs(fy - ny) > OffGridTolerance) return null;
        const double MaxSafe = 9007199254740991.0;
        if (nx > MaxSafe || ny > MaxSafe) return null;
        return ((long)nx, (long)ny);
    }

    private static byte[] VertexBytes((long X, long Y) v) => Concat(I64(v.X), I64(v.Y));

    private static byte[] RingBytes(byte role, IReadOnlyList<(long X, long Y)> vs) =>
        Concat(new[] { Concat(new[] { role }, U32((uint)vs.Count)) }.Concat(vs.Select(VertexBytes)));

    /// <summary>Twice the signed area, with exact integers.</summary>
    private static BigInteger SignedArea2(IReadOnlyList<(long X, long Y)> vs)
    {
        BigInteger a = 0;
        for (var i = 0; i < vs.Count; i++)
        {
            var p = vs[i];
            var q = vs[(i + 1) % vs.Count];
            a += (BigInteger)p.X * q.Y - (BigInteger)q.X * p.Y;
        }
        return a;
    }

    private static int CmpVertex((long X, long Y) a, (long X, long Y) b) =>
        a.X != b.X ? (a.X < b.X ? -1 : 1) : a.Y != b.Y ? (a.Y < b.Y ? -1 : 1) : 0;

    /// <summary>Lexicographic by byte, a shorter prefix first. The same order as Node's Buffer.compare.</summary>
    private static int CompareBytes(byte[] a, byte[] b)
    {
        var c = a.AsSpan().SequenceCompareTo(b);
        return c < 0 ? -1 : c > 0 ? 1 : 0;
    }

    /// <summary>
    /// A ring in its one canonical form: closing vertex dropped, counter clockwise, started at its smallest vertex
    /// (and when that vertex occurs more than once, at the start that gives the smallest bytes).
    /// </summary>
    internal static byte[] CanonicalRing(byte role, IReadOnlyList<(long X, long Y)> closed)
    {
        var vs = closed.ToList();
        // A ring with no vertices has nothing to turn or rotate; the server writes its role and a count of zero.
        if (vs.Count == 0) return RingBytes(role, vs);
        if (vs.Count > 1 && CmpVertex(vs[0], vs[^1]) == 0) vs.RemoveAt(vs.Count - 1);
        if (SignedArea2(vs) < 0) vs.Reverse();
        var min = vs[0];
        foreach (var v in vs) if (CmpVertex(v, min) < 0) min = v;
        byte[]? best = null;
        for (var i = 0; i < vs.Count; i++)
        {
            if (CmpVertex(vs[i], min) != 0) continue;
            var rotated = vs.Skip(i).Concat(vs.Take(i)).ToList();
            var bytes = RingBytes(role, rotated);
            if (best is null || CompareBytes(bytes, best) < 0) best = bytes;
        }
        return best ?? RingBytes(role, vs);
    }

    /// <summary>
    /// The geometry hash of one stored shape. <paramref name="wkb"/> is the shape as well known binary, null when the
    /// feature has no shape. <paramref name="grid"/> is the export's grid; a layer with no geometry passes
    /// <c>hasGeometry: false</c> and gets the word "none".
    /// </summary>
    /// <param name="allowZM">False unless the caller says otherwise: a shape with Z or M is refused, so the check never says "matches" for one
    /// and does not depend on another part having stopped such a layer. The server's hash drops Z and M, so two shapes that differ only in Z or M have the
    /// same hash; only a caller that mirrors the server on purpose (the fixture tests) passes true.</param>
    public static GeomHash HashGeometry(byte[]? wkb, Grid? grid, bool hasGeometry = true, bool allowZM = false)
    {
        if (!hasGeometry) return new GeomHash("none", null);
        if (wkb is null) return new GeomHash("null", null);
        if (grid is null || !(grid.Resolution > 0)) return new GeomHash(RowHashes.Refused, null);
        var g = ParseWkb(wkb);
        if (g is null) return new GeomHash(RowHashes.Refused, null);
        if (!allowZM && g.HasZOrM) return new GeomHash(RowHashes.Refused, null);
        var parts = new List<byte[]>();
        if (g.Kind == 1)
        {
            foreach (var p in g.Points)
            {
                var gp = ToGrid(p, grid);
                if (gp is null) return new GeomHash(RowHashes.Refused, null);
                parts.Add(VertexBytes(gp.Value));
            }
        }
        else if (g.Kind == 2)
        {
            foreach (var line in g.Lines)
            {
                var vs = new List<(long X, long Y)>();
                foreach (var p in line)
                {
                    var gp = ToGrid(p, grid);
                    if (gp is null) return new GeomHash(RowHashes.Refused, null);
                    vs.Add(gp.Value);
                }
                parts.Add(Concat(new[] { U32((uint)vs.Count) }.Concat(vs.Select(VertexBytes))));
            }
        }
        else
        {
            foreach (var poly in g.Polygons)
            {
                for (var ri = 0; ri < poly.Count; ri++)
                {
                    var vs = new List<(long X, long Y)>();
                    foreach (var p in poly[ri])
                    {
                        var gp = ToGrid(p, grid);
                        if (gp is null) return new GeomHash(RowHashes.Refused, null);
                        vs.Add(gp.Value);
                    }
                    // The first ring of each polygon is the exterior, the rest are holes.
                    parts.Add(CanonicalRing(ri == 0 ? (byte)0 : (byte)1, vs));
                }
            }
        }
        parts.Sort(CompareBytes);
        var stream = Concat(new[] { new[] { (byte)g.Kind }, U32((uint)parts.Count) }.Concat(parts));
        return new GeomHash(Sha256Hex(stream), stream);
    }
}
