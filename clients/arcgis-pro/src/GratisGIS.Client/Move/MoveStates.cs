// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>
/// The move state table, a copy of the server's (data-layer/move-state.ts) so the screens know what a person
/// may do from here without a round trip. The server decides; this only keeps the buttons honest.
/// </summary>
public static class MoveStates
{
    private static readonly MoveState[] Copying = { MoveState.Copying, MoveState.Copied, MoveState.Abandoned };

    private static MoveState[] Next(MoveState? s) => s switch
    {
        null => new[] { MoveState.Copying },
        MoveState.Copying => Copying,
        MoveState.Copied => new[] { MoveState.Copying, MoveState.Verified, MoveState.Abandoned },
        MoveState.Verified => new[] { MoveState.Copying, MoveState.Switched, MoveState.Abandoned },
        MoveState.Switched => new[] { MoveState.SwitchedBack },
        MoveState.SwitchedBack => new[] { MoveState.Copying },
        MoveState.Abandoned => new[] { MoveState.Copying },
        _ => Array.Empty<MoveState>(),
    };

    /// <summary>Where a layer may go from <paramref name="current"/>. Null means nobody has moved it.</summary>
    public static IReadOnlyList<MoveState> NextFrom(MoveState? current) => Next(current);

    public static bool CanGo(MoveState? from, MoveState to) => Next(from).Contains(to);

    /// <summary>
    /// Release is an action, not a state: it takes an abandoned copy out of the move so the layer may be shared again
    /// (server: POST move-state/release, audited, after the person confirms). An abandoned copy stays private until then.
    /// </summary>
    public static bool CanRelease(MoveState? s) => s == MoveState.Abandoned;

    /// <summary>A layer still copying is incomplete: it is not offered as moved and the switch refuses it.</summary>
    public static bool IsIncomplete(MoveState? s) => s == MoveState.Copying;

    /// <summary>States where a half made copy may be reachable and the layer must stay private (the server refuses sharing in them).</summary>
    public static bool IsOpen(MoveState? s) => s is MoveState.Copying or MoveState.Copied or MoveState.Verified or MoveState.Abandoned;

    /// <summary>The server's wire names, as they appear in the move state JSON.</summary>
    public static string Wire(MoveState s) => s switch
    {
        MoveState.Copying => "copying",
        MoveState.Copied => "copied",
        MoveState.Verified => "verified",
        MoveState.Switched => "switched",
        MoveState.SwitchedBack => "switchedBack",
        MoveState.Abandoned => "abandoned",
        _ => throw new ArgumentOutOfRangeException(nameof(s)),
    };

    public static MoveState? Parse(string? wire) => wire switch
    {
        null or "" => null,
        "copying" => MoveState.Copying,
        "copied" => MoveState.Copied,
        "verified" => MoveState.Verified,
        "switched" => MoveState.Switched,
        "switchedBack" => MoveState.SwitchedBack,
        "abandoned" => MoveState.Abandoned,
        _ => throw new FormatException($"Unknown move state '{wire}'."),
    };

    /// <summary>The plain words for a state, for the Copy screen.</summary>
    public static string Words(MoveState? s) => s switch
    {
        null => "Not moved",
        MoveState.Copying => "Copying (incomplete, do not use)",
        MoveState.Copied => "Copied, not checked yet",
        MoveState.Verified => "Copied and checked",
        MoveState.Switched => "Switched to GratisGIS",
        MoveState.SwitchedBack => "Switched back",
        MoveState.Abandoned => "Abandoned (private until released)",
        _ => "",
    };
}
