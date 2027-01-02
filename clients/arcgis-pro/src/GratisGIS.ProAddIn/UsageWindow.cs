// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Globalization;
using System.Windows;
using System.Windows.Controls;
using GratisGIS.Client;
using WpfButton = System.Windows.Controls.Button;

namespace GratisGIS.ProAddIn;

/// <summary>
/// What uses an item, as a window: the item and one summary line on top, what uses it grouped by kind, a link to each in the
/// portal, and one highlighted line when data collections follow the map. Nothing else is explained.
/// </summary>
internal static class UsageWindow
{
    public static void Show(UsageReport report, ItemSummary item, string? portalUrl)
    {
        var win = GgUi.Window("What uses this", 520, 460);
        win.ResizeMode = ResizeMode.CanResize;
        win.MinHeight = 260;

        var top = new StackPanel { Margin = new Thickness(20, 20, 20, 0) };
        top.Children.Add(GgUi.Heading(item.Title));
        top.Children.Add(GgUi.Line(TypeName(item.Type), true, 2));
        top.Children.Add(GgUi.Line(report.Summary(item.IsMap), false, 10));
        if (report.Warning(item.IsMap) is { } warning) top.Children.Add(GgUi.Banner(report.Collections.Known ? Tone.Warn : Tone.Stop, warning));

        var list = new StackPanel { Margin = new Thickness(0, 6, 0, 0) };
        foreach (var g in report.Groups())
        {
            var h = new TextBlock { Text = $"{g.Heading} ({g.Items.Count})", FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 12, 0, 4) };
            h.SetResourceReference(TextBlock.ForegroundProperty, "Gg.Text");
            list.Children.Add(h);
            foreach (var i in g.Items) list.Children.Add(Row(i, portalUrl));
        }
        var scroll = new ScrollViewer { VerticalScrollBarVisibility = ScrollBarVisibility.Auto, Content = list, Margin = new Thickness(20, 0, 20, 0) };

        var note = GgUi.Line(UsageReport.HiddenNote, true, 0);
        var close = GgUi.Primary("Close");
        close.IsCancel = true;
        close.Click += (_, _) => win.Close();
        var bottom = new DockPanel { Margin = new Thickness(20, 10, 20, 16), LastChildFill = false };
        note.VerticalAlignment = VerticalAlignment.Center;
        DockPanel.SetDock(close, Dock.Right);
        bottom.Children.Add(close);
        bottom.Children.Add(note);
        note.Margin = new Thickness(0, 0, 12, 0);
        note.MaxWidth = 340;

        var root = new DockPanel();
        DockPanel.SetDock(top, Dock.Top);
        DockPanel.SetDock(bottom, Dock.Bottom);
        root.Children.Add(top);
        root.Children.Add(bottom);
        root.Children.Add(scroll);
        win.Content = root;
        win.Show();
    }

    private static FrameworkElement Row(UsedBy i, string? portalUrl)
    {
        var grid = new Grid { Margin = new Thickness(0, 3, 0, 3) };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var icon = new ContentControl { Content = IconKey(i.Type), Width = 20, Height = 20, Margin = new Thickness(0, 0, 10, 0), VerticalAlignment = VerticalAlignment.Top };
        icon.SetResourceReference(FrameworkElement.StyleProperty, "Gg.TypeIcon");
        var text = new StackPanel();
        var name = new TextBlock { Text = i.Title, TextTrimming = TextTrimming.CharacterEllipsis, ToolTip = i.Title };
        name.SetResourceReference(TextBlock.ForegroundProperty, "Gg.Text");
        text.Children.Add(name);
        var detail = Detail(i);
        if (detail.Length > 0) text.Children.Add(GgUi.Line(detail, true, 0));
        Grid.SetColumn(text, 1);
        grid.Children.Add(icon);
        grid.Children.Add(text);
        if (portalUrl is not null)
        {
            var open = GgUi.Link("Open in portal");
            open.VerticalAlignment = VerticalAlignment.Top;
            open.Margin = new Thickness(10, 0, 0, 0);
            System.Windows.Automation.AutomationProperties.SetName(open, "Open " + i.Title + " in the portal");
            var url = $"{portalUrl.TrimEnd('/')}/items/{i.Id}";
            open.Click += (_, _) => GgUi.OpenInBrowser(url);
            Grid.SetColumn(open, 2);
            grid.Children.Add(open);
        }
        return grid;
    }

    /// <summary>"Shared with Everyone . Updated Dec 3, 2026", using only what the portal told us.</summary>
    internal static string Detail(UsedBy i)
    {
        var parts = new List<string>();
        if (UsageReport.AccessLabel(i.Access) is { Length: > 0 } a) parts.Add("Shared with " + a);
        if (i.UpdatedAt is { } u) parts.Add("Updated " + u.ToLocalTime().ToString("MMM d, yyyy", CultureInfo.CurrentCulture));
        return string.Join("  \u00B7  ", parts);
    }

    private static string IconKey(string type) => type switch { "map" => "map", "data_collection" => "form", "dashboard" => "dash", _ => "feature" };

    private static string TypeName(string type) => type switch
    {
        "map" => "Map", "data_layer" => "Layer", "data_collection" => "Data collection", "dashboard" => "Dashboard", "form" => "Form", "" => "Item",
        _ => char.ToUpperInvariant(type[0]) + type.Substring(1).Replace('_', ' '),
    };
}
