// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Diagnostics;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using ArcGIS.Desktop.Framework;
using ArcGIS.Desktop.Framework.Controls;
using WpfButton = System.Windows.Controls.Button;

namespace GratisGIS.ProAddIn;

/// <summary>How loud a banner is.</summary>
internal enum Tone { Info, Ok, Warn, Stop }

/// <summary>
/// The pieces every GratisGIS window is built from, so they all look and read the same: a heading, at most a line or two,
/// a highlighted banner only when something needs attention, the rest behind a Details link, and a button bar.
/// The rule for every window is to show what will happen to this item and not to explain the rules.
/// </summary>
internal static class GgUi
{
    /// <summary>A window in Pro's style with the GratisGIS palette and styles, in light or dark to match Pro.</summary>
    public static ProWindow Window(string title, double width, double height = double.NaN)
    {
        var win = new ProWindow
        {
            Title = title, Width = width, SizeToContent = double.IsNaN(height) ? SizeToContent.Height : SizeToContent.Manual,
            WindowStartupLocation = WindowStartupLocation.CenterOwner, ShowInTaskbar = false, ResizeMode = ResizeMode.NoResize,
            Owner = FrameworkApplication.Current.MainWindow,
        };
        if (!double.IsNaN(height)) win.Height = height;
        win.Resources.MergedDictionaries.Add(Theme.Palette());
        win.Resources.MergedDictionaries.Add(new ResourceDictionary { Source = new Uri("/GratisGIS.ProAddIn;component/Views/GgStyles.xaml", UriKind.Relative) });
        win.SetResourceReference(Control.BackgroundProperty, "Gg.Bg");
        return win;
    }

    public static TextBlock Heading(string text, string? small = null)
    {
        var t = new TextBlock { Text = text, FontSize = 16, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap };
        t.SetResourceReference(TextBlock.ForegroundProperty, "Gg.Text");
        return t;
    }

    /// <summary>A line of plain text. Muted by default.</summary>
    public static TextBlock Line(string text, bool muted = true, double top = 4)
    {
        var t = new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, top, 0, 0) };
        t.SetResourceReference(TextBlock.ForegroundProperty, muted ? "Gg.Text2" : "Gg.Text");
        return t;
    }

    /// <summary>A highlighted line. Used only when something needs the person's attention.</summary>
    public static Border Banner(Tone tone, string text, double top = 10)
    {
        var (bg, fg) = tone switch { Tone.Warn => ("Gg.WarnBg", "Gg.WarnText"), Tone.Stop => ("Gg.StopBg", "Gg.StopText"), Tone.Ok => ("Gg.OkBg", "Gg.OkText"), _ => ("Gg.Bg2", "Gg.Text") };
        var t = new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap };
        t.SetResourceReference(TextBlock.ForegroundProperty, fg);
        var b = new Border { Child = t, Padding = new Thickness(10, 8, 10, 8), CornerRadius = new CornerRadius(4), Margin = new Thickness(0, top, 0, 0) };
        b.SetResourceReference(Border.BackgroundProperty, bg);
        return b;
    }

    /// <summary>A "Details" link that opens the extra text under it. Nothing is hidden that the person has to decide on.</summary>
    public static FrameworkElement Details(string text, string label = "Details", double top = 10)
    {
        var body = new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap, Visibility = Visibility.Collapsed, Margin = new Thickness(0, 6, 0, 0) };
        body.SetResourceReference(TextBlock.ForegroundProperty, "Gg.Text2");
        var link = Link(label);
        link.Click += (_, _) =>
        {
            body.Visibility = body.Visibility == Visibility.Visible ? Visibility.Collapsed : Visibility.Visible;
            System.Windows.Automation.AutomationProperties.SetName(link, body.Visibility == Visibility.Visible ? "Hide " + label : label);
        };
        var p = new StackPanel { Margin = new Thickness(0, top, 0, 0) };
        p.Children.Add(link);
        p.Children.Add(body);
        return p;
    }

    public static WpfButton Link(string text)
    {
        var tb = new TextBlock { Text = text, TextDecorations = TextDecorations.Underline };
        var b = new WpfButton { Content = tb, HorizontalAlignment = HorizontalAlignment.Left };
        b.SetResourceReference(FrameworkElement.StyleProperty, "Gg.LinkButton");
        return b;
    }

    /// <summary>The bar of buttons at the bottom right, the action on the left and the way out on the right.</summary>
    public static StackPanel Buttons(params WpfButton[] buttons)
    {
        var p = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(0, 14, 0, 0) };
        foreach (var b in buttons) { b.Margin = new Thickness(8, 0, 0, 0); b.MinWidth = 80; p.Children.Add(b); }
        return p;
    }

    public static WpfButton Primary(string text, bool isDefault = true)
    {
        var b = new WpfButton { Content = new TextBlock { Text = text }, IsDefault = isDefault };
        b.SetResourceReference(FrameworkElement.StyleProperty, "Gg.PrimaryButton");
        return b;
    }

    public static WpfButton Secondary(string text, bool isCancel = false) => new() { Content = new TextBlock { Text = text }, IsCancel = isCancel };

    /// <summary>A question that needs a decision: a heading, one or two lines, a Details link, and two buttons named for what they do. Enter and Esc give the safe answer.</summary>
    public static bool Ask(string heading, string line, string? details, string yes, string no)
    {
        var win = Window("GratisGIS", 440);
        var root = new StackPanel { Margin = new Thickness(20) };
        root.Children.Add(Heading(heading));
        if (line.Length > 0) root.Children.Add(Line(line, true, 6));
        if (!string.IsNullOrEmpty(details)) root.Children.Add(Details(details));
        // The buttons are named for what they do. Enter and Esc both give the safe answer (the second button).
        var ok = Secondary(yes);
        var cancel = Secondary(no, isCancel: true);
        cancel.IsDefault = true;
        var result = false;
        ok.Click += (_, _) => { result = true; win.Close(); };
        cancel.Click += (_, _) => win.Close();
        root.Children.Add(Buttons(ok, cancel));
        win.Content = root;
        win.Loaded += (_, _) => cancel.Focus();
        win.ShowDialog();
        return result;
    }

    /// <summary>A message that someone must read: a heading, one or two lines, optional banner and Details. One OK button.</summary>
    public static void Tell(string heading, string line = "", string? details = null, Tone? banner = null, string? bannerText = null, string? actionText = null, string? actionUrl = null)
    {
        var win = Window("GratisGIS", 440);
        var root = new StackPanel { Margin = new Thickness(20) };
        root.Children.Add(Heading(heading));
        if (line.Length > 0) root.Children.Add(Line(line, true, 6));
        if (banner is { } t && !string.IsNullOrEmpty(bannerText)) root.Children.Add(Banner(t, bannerText));
        if (!string.IsNullOrEmpty(details)) root.Children.Add(Details(details));
        if (!string.IsNullOrEmpty(actionText) && !string.IsNullOrEmpty(actionUrl))
        {
            var action = Link(actionText);
            action.Margin = new Thickness(0, 10, 0, 0);
            action.Click += (_, _) => OpenInBrowser(actionUrl);
            root.Children.Add(action);
        }
        var ok = Primary("OK");
        ok.IsCancel = true;
        ok.Click += (_, _) => win.Close();
        root.Children.Add(Buttons(ok));
        win.Content = root;
        win.Show();
    }

    /// <summary>
    /// Pro's own notification in the corner, for a result that needs nothing from the person. If Pro refuses it the same words
    /// come up as a small window, so a result is never lost.
    /// </summary>
    public static void Notify(string title, string message)
    {
        try
        {
            FrameworkApplication.AddNotification(new Notification { Title = title, Message = message });
        }
        catch (Exception) { Tell(title, message); }
    }

    public static void OpenInBrowser(string url)
    {
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch (Exception) { /* no browser: nothing to show */ }
    }
}
