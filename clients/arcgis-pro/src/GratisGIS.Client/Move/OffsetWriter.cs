// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>How to read a local time that does not exist because the clock moved forward.</summary>
public enum GapChoice { Stop, AfterGap }

/// <summary>How to read a local time that happened twice because the clock moved back.</summary>
public enum OverlapChoice { Stop, First, Second }

public enum LocalTimeKind { Normal, Gap, Overlap, Utc, UnknownKind }

/// <summary>What a source value means. A value carries this with it, so a UTC value is never read as local time.</summary>
public enum SourceKind { WallClock, Utc, Unknown }

/// <summary>A date and time as read from the source, with what it means.</summary>
public readonly record struct SourceTime(DateTime Value, SourceKind Kind)
{
    public static SourceTime Wall(DateTime v) => new(v, SourceKind.WallClock);
    public static SourceTime Utc(DateTime v) => new(v, SourceKind.Utc);
    public static SourceTime Unknown(DateTime v) => new(v, SourceKind.Unknown);
}

/// <param name="Value">The instant with its offset, or null when the row stops the move.</param>
public sealed record OffsetResult(DateTimeOffset? Value, LocalTimeKind Kind)
{
    public bool Stopped => Value is null;
}

/// <summary>
/// Writes each date and time with its offset (plan D1), so the portal stores an instant and the row hash can
/// compare it. A time in a daylight saving gap (does not exist) or overlap (happens twice) is a stop that
/// names the row unless the person chose how to read it. A guess is never made: the choice comes from the
/// Copy screen and its counts go into the report.
/// </summary>
public sealed class OffsetWriter
{
    private readonly TimeZoneInfo _zone;
    private readonly GapChoice _gap;
    private readonly OverlapChoice _overlap;

    public OffsetWriter(TimeZoneInfo zone, GapChoice gap = GapChoice.Stop, OverlapChoice overlap = OverlapChoice.Stop)
    {
        _zone = zone;
        _gap = gap;
        _overlap = overlap;
    }

    public long GapRows { get; private set; }
    public long OverlapRows { get; private set; }

    /// <summary>The first rows that stopped, so the message can name them.</summary>
    public IReadOnlyList<string> StoppedRows => _stopped;
    private readonly List<string> _stopped = new();
    private const int NamedRows = 20;

    public long UnknownKindRows { get; private set; }

    /// <summary>A date with no time of day. It has no clock, so it never goes through the daylight saving logic
    /// (some zones change their clocks at midnight, and a plain date at 00:00 would land in a gap).</summary>
    public static string WriteDateOnly(DateOnly d) => d.ToString("yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture);

    /// <param name="value">A date and time and what it means. A UTC value is kept as the instant it is, a wall clock
    /// value is read in the chosen zone, and a value of unknown kind stops the move: nothing is guessed.</param>
    /// <param name="rowName">How the person finds the row (its object id), for the stop message.</param>
    public OffsetResult Write(SourceTime value, string rowName)
    {
        if (value.Kind == SourceKind.Utc)
            return new OffsetResult(new DateTimeOffset(DateTime.SpecifyKind(value.Value, DateTimeKind.Utc)), LocalTimeKind.Utc);
        if (value.Kind == SourceKind.Unknown)
        {
            UnknownKindRows++;
            return Stop(rowName, LocalTimeKind.UnknownKind);
        }
        var local = DateTime.SpecifyKind(value.Value, DateTimeKind.Unspecified);

        if (_zone.IsInvalidTime(local))
        {
            GapRows++;
            if (_gap == GapChoice.Stop) return Stop(rowName, LocalTimeKind.Gap);
            // The clock moved forward over this time. Read it with the offset in force before the jump, which lands it
            // just after the gap.
            var before = _zone.GetUtcOffset(local.AddHours(-3));
            return new OffsetResult(new DateTimeOffset(local, before), LocalTimeKind.Gap);
        }

        if (_zone.IsAmbiguousTime(local))
        {
            OverlapRows++;
            if (_overlap == OverlapChoice.Stop) return Stop(rowName, LocalTimeKind.Overlap);
            var offsets = _zone.GetAmbiguousTimeOffsets(local).OrderByDescending(o => o).ToArray();
            // The larger offset is the first time (still daylight), the smaller the second (standard).
            var o = _overlap == OverlapChoice.First ? offsets[0] : offsets[^1];
            return new OffsetResult(new DateTimeOffset(local, o), LocalTimeKind.Overlap);
        }

        return new OffsetResult(new DateTimeOffset(local, _zone.GetUtcOffset(local)), LocalTimeKind.Normal);
    }

    /// <summary>The ISO 8601 text the import takes, with the offset.</summary>
    public static string Iso(DateTimeOffset v) => v.ToString("yyyy-MM-dd'T'HH:mm:ss.FFFFFFFzzz", System.Globalization.CultureInfo.InvariantCulture);

    /// <summary>The line for the report: how many rows needed a reading, and which one was used.</summary>
    public string Summary() =>
        (UnknownKindRows > 0 ? $"{UnknownKindRows} value(s) of unknown kind (move stops). " : "") +
        $"Daylight saving: {GapRows} time(s) that did not exist ({(_gap == GapChoice.Stop ? "move stops" : "read as the clock moved forward one hour")}), " +
        $"{OverlapRows} time(s) that happened twice ({(_overlap switch { OverlapChoice.Stop => "move stops", OverlapChoice.First => "read as the first time", _ => "read as the second time" })}).";

    private OffsetResult Stop(string rowName, LocalTimeKind kind)
    {
        if (_stopped.Count < NamedRows) _stopped.Add(rowName);
        return new OffsetResult(null, kind);
    }
}
