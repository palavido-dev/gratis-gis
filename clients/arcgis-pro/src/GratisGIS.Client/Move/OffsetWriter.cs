// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>How to read a local time that does not exist because the clock moved forward.</summary>
public enum GapChoice { Stop, AfterGap }

/// <summary>How to read a local time that happened twice because the clock moved back.</summary>
public enum OverlapChoice { Stop, First, Second }

public enum LocalTimeKind { Normal, Gap, Overlap }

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

    /// <param name="local">A wall clock time with no zone (Kind Unspecified). A value that already has a zone is not this writer's job.</param>
    /// <param name="rowName">How the person finds the row (its object id), for the stop message.</param>
    public OffsetResult Write(DateTime local, string rowName)
    {
        if (local.Kind != DateTimeKind.Unspecified)
            local = DateTime.SpecifyKind(local, DateTimeKind.Unspecified);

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
        $"Daylight saving: {GapRows} time(s) that did not exist ({(_gap == GapChoice.Stop ? "move stops" : "read as just after the gap")}), " +
        $"{OverlapRows} time(s) that happened twice ({(_overlap switch { OverlapChoice.Stop => "move stops", OverlapChoice.First => "read as the first time", _ => "read as the second time" })}).";

    private OffsetResult Stop(string rowName, LocalTimeKind kind)
    {
        if (_stopped.Count < NamedRows) _stopped.Add(rowName);
        return new OffsetResult(null, kind);
    }
}
