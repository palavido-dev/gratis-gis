// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Globalization;
using System.Numerics;

namespace GratisGIS.Client.Move;

/// <summary>
/// What the source side says it left out of the check on purpose (row hash spec A5). Both are real differences the hash
/// cannot show, so the report counts them and never hides them.
/// </summary>
public sealed class AdaptNotes
{
    /// <summary>Text values that were empty or only white space. The import stores them as no value, and the hash reads them as none.</summary>
    public long BlankTextAsNull { get; internal set; }

    /// <summary>Times finer than a millisecond. The import keeps them to the millisecond.</summary>
    public long FinerThanMillisecond { get; internal set; }

    public IReadOnlyList<string> Lines()
    {
        var l = new List<string>();
        if (BlankTextAsNull > 0)
            l.Add($"{BlankTextAsNull} text value(s) were empty or only spaces. GratisGIS keeps them as no value, so the check does not tell them apart.");
        if (FinerThanMillisecond > 0)
            l.Add($"{FinerThanMillisecond} time(s) were finer than a millisecond. GratisGIS keeps times to the millisecond, so the check does not see the rest.");
        return l;
    }
}

/// <param name="Cell">What the portal would hold for this value, in the form the server hashes. Null is no value.</param>
/// <param name="CannotHash">Set when the value cannot be turned into a hashable form at all (a time that stops the move, a type the portal cannot hold). The row can never match.</param>
public sealed record AdaptedCell(RawCell? Cell, string? CannotHash = null)
{
    public bool Failed => CannotHash is not null;
}

/// <summary>
/// Turns a value as Pro reads it into the form the server hashes: the jsonb type word and the text the portal would
/// store. This is the step where a wrong-but-equal value could come from (a zone applied the same wrong way on both
/// sides, a float widened before it is printed, a GUID with braces), so each rule here has a hand-written case.
///
/// Dates are read with the same <see cref="OffsetWriter"/> the copy uses, with the same zone and the same choice for a
/// time that does not exist or happens twice, so the source side names the same instant the portal stores.
/// </summary>
public sealed class SourceValueAdapter
{
    private readonly OffsetWriter? _writer;
    public AdaptNotes Notes { get; } = new();

    /// <param name="writer">The writer the copy uses for date and times. Null when the layer has none.</param>
    public SourceValueAdapter(OffsetWriter? writer) { _writer = writer; }

    private static readonly CultureInfo Inv = CultureInfo.InvariantCulture;
    private static readonly BigInteger MaxExact = BigInteger.Pow(2, 53);

    public AdaptedCell Adapt(HashKind kind, object? value, string rowName)
    {
        switch (value)
        {
            case null:
            case DBNull:
                return new AdaptedCell(null);
            case string s:
                if (RowHash.IsBlankText(s) && kind is HashKind.Text or HashKind.TimeOnly or HashKind.Guid) Notes.BlankTextAsNull++;
                return new AdaptedCell(new RawCell("string", s));
            case byte or sbyte or short or ushort or int or uint or long:
                return new AdaptedCell(new RawCell("number", Convert.ToString(value, Inv)));
            case ulong u:
                return new AdaptedCell(new RawCell("number", u.ToString(Inv)));
            case float f:
                // A float is widened to the double it is first, then printed to the shortest text that reads back to it.
                return Number((double)f);
            case double d:
                return Number(d);
            case decimal m:
                return new AdaptedCell(new RawCell("number", m.ToString(Inv)));
            case Guid g:
                return new AdaptedCell(new RawCell("string", g.ToString("D", Inv).ToLowerInvariant()));
            case DateOnly d:
                return new AdaptedCell(new RawCell("string", OffsetWriter.WriteDateOnly(d)));
            case TimeOnly t:
                if (t.Ticks % TimeSpan.TicksPerMillisecond != 0) Notes.FinerThanMillisecond++;
                return new AdaptedCell(new RawCell("string",
                    $"{t.Hour.ToString("00", Inv)}:{t.Minute.ToString("00", Inv)}:{t.Second.ToString("00", Inv)}.{(t.Ticks % TimeSpan.TicksPerSecond).ToString("0000000", Inv)}"));
            case DateTimeOffset o:
                if (o.Ticks % TimeSpan.TicksPerMillisecond != 0) Notes.FinerThanMillisecond++;
                return new AdaptedCell(new RawCell("string", OffsetWriter.Iso(o)));
            case SourceTime st:
                return Time(kind, st, rowName);
            case DateTime dt:
                // A value of kind Local means this computer's zone, which is never the layer's: nothing is guessed.
                return Time(kind, new SourceTime(dt, dt.Kind switch
                {
                    DateTimeKind.Utc => SourceKind.Utc,
                    DateTimeKind.Unspecified => SourceKind.WallClock,
                    _ => SourceKind.Unknown,
                }), rowName);
            default:
                return new AdaptedCell(null, $"a value of type {value.GetType().Name} cannot be held by the portal");
        }
    }

    /// <summary>
    /// A number as the portal's stored text. A whole number is written as its exact digits (never as 1E+21), so the
    /// rule for a whole number past 2^53 in a double field sees it. Anything else is the shortest text that reads back.
    /// </summary>
    private static AdaptedCell Number(double d)
    {
        if (!double.IsFinite(d)) return new AdaptedCell(new RawCell("number", d.ToString("R", Inv)));
        if (d == Math.Floor(d)) return new AdaptedCell(new RawCell("number", new BigInteger(d).ToString(Inv)));
        return new AdaptedCell(new RawCell("number", d.ToString("R", Inv)));
    }

    private AdaptedCell Time(HashKind kind, SourceTime st, string rowName)
    {
        if (kind == HashKind.DateOnly)
            return new AdaptedCell(new RawCell("string", OffsetWriter.WriteDateOnly(DateOnly.FromDateTime(st.Value))));
        if (st.Value.Ticks % TimeSpan.TicksPerMillisecond != 0) Notes.FinerThanMillisecond++;
        if (_writer is null) return new AdaptedCell(null, "no time zone was chosen for this layer's dates");
        var r = _writer.Write(st, rowName);
        if (r.Value is null) return new AdaptedCell(null, $"the time in row {rowName} cannot be placed ({r.Kind})");
        return new AdaptedCell(new RawCell("string", OffsetWriter.Iso(r.Value.Value)));
    }
}
