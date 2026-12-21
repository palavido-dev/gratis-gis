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
