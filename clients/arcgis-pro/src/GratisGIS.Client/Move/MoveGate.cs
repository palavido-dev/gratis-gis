// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>The person turned nothing on: the actions that copy, switch or repoint a real layer are off until the add-in has been tried in Pro.</summary>
public sealed class MoveNotEnabledException() : Exception(
    "Copying and switching real layers is turned off in this version of the add-in. It is switched on after it has been tried in ArcGIS Pro. Nothing was changed.");

/// <summary>
/// The setting that keeps every action on a real layer out of reach until Matt has tried the add-in in Pro. It is off by default and
/// only the person's own setting turns it on. Every button handler and every Pro-side action that copies, switches or repoints a real
/// layer calls <see cref="Require"/> first, and <c>Config.daml</c> registers no such button until it is on (a test guards that).
/// </summary>
public sealed class MoveGate
{
    private readonly Func<bool> _on;

    /// <param name="isOn">Reads the person's setting. Null means off.</param>
    public MoveGate(Func<bool>? isOn = null) => _on = isOn ?? (() => false);

    /// <summary>True only when the setting reads as on. A reader that fails counts as off, as <see cref="Require"/> does.</summary>
    public bool IsOn
    {
        get { try { return _on(); } catch (Exception) { return false; } }
    }

    /// <summary>Throws <see cref="MoveNotEnabledException"/> when the setting is off. The default is off, so a forgotten setting stops the action.</summary>
    public void Require()
    {
        if (!IsOn) throw new MoveNotEnabledException();
    }
}
