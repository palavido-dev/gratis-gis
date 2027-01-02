// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>A rough size for the zipped export, good enough to say "clearly too little room" and nothing finer. Always labeled as an estimate.</summary>
public static class ExportEstimate
{
    private const int RowOverhead = 64;
    private const int PointBytes = 24;
    private const int ShapeBytes = 400;
    private const int TextAverageCap = 100;
    private const double ZipRatio = 0.5;

    public static long Bytes(long rows, IReadOnlyList<FieldFacts> fields, bool hasGeometry, bool isPoint)
    {
        long perRow = RowOverhead;
        foreach (var f in fields)
            perRow += f.Kind == FieldKind.Text ? Math.Min(f.Length ?? TextAverageCap, TextAverageCap) : 8;
        if (hasGeometry) perRow += isPoint ? PointBytes : ShapeBytes;
        return (long)(Math.Max(0, rows) * perRow * ZipRatio);
    }
}
