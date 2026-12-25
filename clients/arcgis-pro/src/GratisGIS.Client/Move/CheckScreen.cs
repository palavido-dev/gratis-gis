// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>One block of findings on the Check screen, in the order the person should read them.</summary>
public sealed record FindingGroup(string Title, Severity Severity, IReadOnlyList<Finding> Items);

/// <summary>
/// A check result and the warnings accepted for exactly that result, as one value. Only <see cref="CheckScreen"/> makes one, so
/// an acceptance can never be paired with a result it was not given for: an acceptance carries its result's id and never matches another.
/// </summary>
public sealed class CheckSnapshot
{
    public CheckResult Result { get; }
    public IReadOnlySet<string> Accepted { get; }
    internal CheckSnapshot(CheckResult result, IEnumerable<string> accepted)
    {
        Result = result;
        Accepted = new HashSet<string>(accepted, StringComparer.Ordinal);
    }
    /// <summary>The warnings of this result that were accepted: an acceptance counts only when its key belongs to this result.</summary>
    public int WarningsLeft => Result.KeyedWarnings.Count(w => !Accepted.Contains(w.Key));
    public IEnumerable<KeyedFinding> WarningsNotAccepted => Result.KeyedWarnings.Where(w => !Accepted.Contains(w.Key));
}

/// <summary>
/// The state behind the Check screen, with no Esri or WPF types. It holds one result and the warnings the person accepted
/// by the finding's own key. A new result (the person fixed something and looked again) clears every acceptance, because a warning that
/// looks the same may now mean something else. Only a warning can be accepted; a stop or an unchecked item never can.
/// </summary>
public sealed class CheckScreen
{
    private readonly HashSet<string> _accepted = new(StringComparer.Ordinal);

    public CheckResult? Result { get; private set; }
    public IReadOnlySet<string> Accepted => _accepted;

    /// <summary>Show a new result. Acceptances from an earlier look are dropped.</summary>
    public void Show(CheckResult result)
    {
        ArgumentNullException.ThrowIfNull(result);
        // A copy, so changing the caller's list later cannot change what counts as ready.
        Result = new CheckResult { Layer = result.Layer, Findings = result.Findings.ToArray(), Complete = result.Complete }; // a new id on every look
        _accepted.Clear();
    }

    /// <summary>Accept or take back one warning, named by its <see cref="KeyedFinding.Key"/> (from <see cref="CheckResult.KeyedWarnings"/>). False when no such warning is on this result.</summary>
    public bool SetAccepted(string key, bool accepted)
    {
        if (Result?.KeyedWarnings.Any(w => w.Key == key) != true) return false;
        if (accepted) _accepted.Add(key); else _accepted.Remove(key);
        return true;
    }

    /// <summary>Accept every warning at once. Offered only when there is no stop and nothing unchecked, so a person is never asked to accept around a stop.</summary>
    public bool AcceptAll()
    {
        if (Result is not { Ready: true }) return false;
        foreach (var w in Result.KeyedWarnings) _accepted.Add(w.Key);
        return true;
    }

    /// <summary>The shown result and its acceptances as one value, for the Copy screen. Null when nothing has been shown.</summary>
    public CheckSnapshot? Snapshot() => Result is null ? null : new CheckSnapshot(Result, _accepted);

    public int WarningsLeft => Result is null ? 0 : Result.KeyedWarnings.Count(w => !_accepted.Contains(w.Key));

    /// <summary>True when the copy may be offered from this result: ready, and every warning accepted.</summary>
    public bool ReadyToCopy => Result is { Ready: true } && WarningsLeft == 0;

    public string Headline => Result?.Headline ?? "Not checked yet.";

    /// <summary>What the screen shows: stops first, then things not checked, then warnings, then what comes across unchanged. Empty groups are left out.</summary>
    public IReadOnlyList<FindingGroup> Groups()
    {
        if (Result is null) return Array.Empty<FindingGroup>();
        var o = new List<FindingGroup>();
        void Add(string title, Severity s, IEnumerable<Finding> items)
        {
            var l = items.ToList();
            if (l.Count > 0) o.Add(new FindingGroup(title, s, l));
        }
        Add("Must be dealt with first", Severity.Stop, Result.Stops);
        Add("Not checked", Severity.NotChecked, Result.NotChecked);
        Add("To accept before copying", Severity.Warning, Result.Warnings);
        Add("What comes across", Severity.Info, Result.Infos);
        return o;
    }
}
