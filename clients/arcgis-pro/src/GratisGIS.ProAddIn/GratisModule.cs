// SPDX-License-Identifier: AGPL-3.0-or-later
using ArcGIS.Desktop.Framework;
using ArcGIS.Desktop.Framework.Contracts;

namespace GratisGIS.ProAddIn;

/// <summary>The add-in's module. Holds the one portal session for this Pro process.</summary>
internal sealed class GratisModule : Module
{
    private static GratisModule? _this;
    public static GratisModule Current => _this ??= (GratisModule)FrameworkApplication.FindModule("GratisGIS_Module");

    public PortalSession Session { get; } = new();

    protected override bool CanUnload() => true;

    /// <summary>Loads with Pro so the ribbon reflects a saved sign-in without anyone opening the pane.</summary>
    protected override bool Initialize()
    {
        Session.Changed += SyncRibbon;
        if (PortalSession.LastPortalUrl is { Length: > 0 } last)
            _ = Session.TryResumeAsync(last); // quiet; a failed resume just leaves the ribbon signed out
        return base.Initialize();
    }

    /// <summary>The ribbon enables its buttons from a state; the sign-out caption names who is signed in.</summary>
    private void SyncRibbon()
    {
        if (Session.IsSignedIn) FrameworkApplication.State.Activate("gratis_signed_in_state");
        else FrameworkApplication.State.Deactivate("gratis_signed_in_state");
        if (FrameworkApplication.GetPlugInWrapper("GratisGIS_SignOut") is IPlugInWrapper w)
            w.Caption = Session.IsSignedIn && Session.Username is { Length: > 0 } u ? $"Sign out {u}" : "Sign out";
    }
}

internal sealed class SignInButton : Button
{
    protected override void OnClick() =>
        FrameworkApplication.DockPaneManager.Find("GratisGIS_Catalog")?.Activate();
}

internal sealed class ShowCatalogButton : Button
{
    protected override void OnClick() =>
        FrameworkApplication.DockPaneManager.Find("GratisGIS_Catalog")?.Activate();
}

internal sealed class SignOutButton : Button
{
    protected override async void OnClick() => await GratisModule.Current.Session.SignOutAsync();
}
