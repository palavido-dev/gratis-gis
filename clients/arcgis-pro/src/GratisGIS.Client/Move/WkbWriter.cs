// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Buffers.Binary;

namespace GratisGIS.Client.Move;

// ====================================================================================================
// Well known binary for the check's source side: two dimensions only (Z and M are never hashed), little endian, multi types for
// lines and polygons. The hash reads vertices and which ring is a hole; it does not depend on how holes are grouped with their exteriors.
// ====================================================================================================

public static class WkbWriter
{
    /// <summary>
    /// A vertex moved to the nearest cell of the export's grid, the way Pro does when it writes the export. The hash only takes vertices that are on the grid
    /// (anything else is refused, never rounded on the quiet), so the source side is snapped first and the snap is the one place that rounding happens.
    /// </summary>
    public static (double X, double Y) Snap(Grid g, double x, double y) =>
        (g.Xmin + Math.Round((x - g.Xmin) / g.Resolution, MidpointRounding.AwayFromZero) * g.Resolution,
         g.Ymin + Math.Round((y - g.Ymin) / g.Resolution, MidpointRounding.AwayFromZero) * g.Resolution);

    public static byte[] Point(double x, double y) => Build(1, w => { w.Xy(x, y); });

    public static byte[] MultiPoint(IReadOnlyList<(double X, double Y)> points) =>
        Build(4, w =>
        {
            w.U32((uint)points.Count);
            foreach (var p in points) w.Bytes(Point(p.X, p.Y));
        });

    /// <summary>One line string per part, in the order given.</summary>
    public static byte[] MultiLine(IReadOnlyList<IReadOnlyList<(double X, double Y)>> parts) =>
        Build(5, w =>
        {
            w.U32((uint)parts.Count);
            foreach (var part in parts) w.Bytes(Build(2, pw => { pw.U32((uint)part.Count); foreach (var v in part) pw.Xy(v.X, v.Y); }));
        });

    /// <summary>
    /// Rings with a flag saying which are holes. Each exterior ring starts a polygon, and each hole goes into the first polygon (which exterior a hole
    /// belongs to does not change the hash). Returns null when there are holes and no exterior ring to put them in: that shape cannot be written, and the
    /// caller must not pretend it has none.
    /// </summary>
    public static byte[]? MultiPolygon(IReadOnlyList<(IReadOnlyList<(double X, double Y)> Ring, bool IsHole)> rings)
    {
        if (rings.Count == 0) return null;
        var polys = new List<List<IReadOnlyList<(double X, double Y)>>>();
        foreach (var (ring, hole) in rings.Where(r => !r.IsHole)) polys.Add(new() { ring });
        if (polys.Count == 0) return null;
        foreach (var (ring, hole) in rings.Where(r => r.IsHole)) polys[0].Add(ring);
        return Build(6, w =>
        {
            w.U32((uint)polys.Count);
            foreach (var poly in polys)
                w.Bytes(Build(3, pw =>
                {
                    pw.U32((uint)poly.Count);
                    foreach (var ring in poly) { pw.U32((uint)ring.Count); foreach (var v in ring) pw.Xy(v.X, v.Y); }
                }));
        });
    }

    private static byte[] Build(uint type, Action<Sink> body)
    {
        var w = new Sink();
        w.Byte(1);
        w.U32(type);
        body(w);
        return w.ToArray();
    }

    private sealed class Sink
    {
        private readonly MemoryStream _m = new();
        public void Byte(byte b) => _m.WriteByte(b);
        public void U32(uint v) { Span<byte> s = stackalloc byte[4]; BinaryPrimitives.WriteUInt32LittleEndian(s, v); _m.Write(s); }
        public void F64(double v) { Span<byte> s = stackalloc byte[8]; BinaryPrimitives.WriteDoubleLittleEndian(s, v); _m.Write(s); }
        public void Xy(double x, double y) { F64(x); F64(y); }
        public void Bytes(byte[] b) => _m.Write(b);
        public byte[] ToArray() => _m.ToArray();
    }
}
