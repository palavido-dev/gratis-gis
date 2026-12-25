// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>One block of findings on the Check screen, in the order the person should read them.</summary>
public sealed record FindingGroup(string Title, Severity Severity, IReadOnlyList<Finding> Items);

/// <summary>
/// The state behind the Check screen, with no Esri or WPF types. It holds one result and the warnings the person accepted
/// by code. A new result (the person fixed something and looked again) clears every acceptance, because a warning that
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
        Result = result ?? throw new ArgumentNullException(nameof(result));
        _accepted.Clear();
    }

    /// <summary>Accept or take back one warning. False when the code is not a warning on this result.</summary>
    public bool SetAccepted(string code, bool accepted)
    {
        if (Result?.Warnings.Any(w => w.Code == code) != true) return false;
        if (accepted) _accepted.Add(code); else _accepted.Remove(code);
        return true;
    }

    /// <summary>Accept every warning at once. Offered only when there is no stop and nothing unchecked, so a person is never asked to accept around a stop.</summary>
    public bool AcceptAll()
    {
        if (Result is not { Ready: true }) return false;
        foreach (var w in Result.Warnings) _accepted.Add(w.Code);
        return true;
    }

    public int WarningsLeft => Result is null ? 0 : Result.Warnings.Count(w => !_accepted.Contains(w.Code));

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
