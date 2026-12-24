// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: written from the Pro SDK reference without Pro to compile in.
using System.Text;
using System.Windows;
using System.Windows.Controls;
using ArcGIS.Desktop.Framework.Controls;
using ArcGIS.Desktop.Mapping;
using GratisGIS.Client.Move;
using ProButton = ArcGIS.Desktop.Framework.Contracts.Button;
using ProMessageBox = ArcGIS.Desktop.Framework.Dialogs.MessageBox;

namespace GratisGIS.ProAddIn;

/// <summary>
/// "Check before moving": reads the selected feature class and says what stops a move, what changes and what comes
/// across. Read only. Copying is not built into this screen yet, so the button says what it would do and stays off.
/// </summary>
internal sealed class CheckBeforeMovingButton : ProButton
{
    protected override async void OnClick()
    {
        try
        {
            var layer = MapView.Active?.GetSelectedLayers().OfType<FeatureLayer>().FirstOrDefault();
            if (layer is null) { ProMessageBox.Show("Select a feature layer in the Contents pane first.", "GratisGIS"); return; }
            var facts = await MoveCheckReader.ReadAsync(layer);
            MoveCheckWindow.Show(MoveCheck.Evaluate(facts));
        }
        catch (Exception ex) { ProMessageBox.Show("Could not check the layer: " + ex.Message, "GratisGIS"); }
    }
}

internal sealed class MoveCheckWindow : ProWindow
{
    public static string ReportText(CheckResult r)
    {
        var sb = new StringBuilder();
        void Section(string head, IEnumerable<Finding> items)
        {
            var list = items.ToList();
            if (list.Count == 0) return;
            sb.AppendLine(head).AppendLine();
            foreach (var f in list)
            {
                sb.AppendLine(f.Title).AppendLine("  " + f.Detail);
                if (f.Fix is not null) sb.AppendLine("  To fix: " + f.Fix);
                sb.AppendLine();
            }
        }
        Section("Stops: nothing is copied until these are dealt with", r.Stops);
        Section("Warnings: you accept these before the copy", r.Warnings);
        Section("What comes across", r.Infos);
        sb.AppendLine("Not read in this version").AppendLine();
        foreach (var line in MoveCheckReader.NotReadYet) sb.AppendLine("  " + line);
        return sb.ToString();
    }

    public static void Show(CheckResult result)
    {
        var w = new MoveCheckWindow
        {
            Title = result.Heading, Width = 640, Height = 560, WindowStartupLocation = WindowStartupLocation.CenterOwner,
        };
        var text = ReportText(result);
        var head = new TextBlock
        {
            Text = result.CanCopy
                ? $"{result.Stops.Count()} stops, {result.Warnings.Count()} warnings. Nothing was changed."
                : $"{result.Stops.Count()} stop(s) must be dealt with first. Nothing was changed.",
            FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 0, 8), TextWrapping = TextWrapping.Wrap,
        };
        var box = new TextBox
        {
            Text = text, IsReadOnly = true, TextWrapping = TextWrapping.Wrap, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
        };
        var save = new Button { Content = "Save report", Padding = new Thickness(12, 4, 12, 4), Margin = new Thickness(0, 0, 8, 0) };
        save.Click += (_, _) =>
        {
            var dlg = new Microsoft.Win32.SaveFileDialog { FileName = "move-check.txt", Filter = "Text|*.txt" };
            if (dlg.ShowDialog() == true) File.WriteAllText(dlg.FileName, result.Heading + "\n\n" + text);
        };
        var copy = new Button { Content = result.ButtonText, IsEnabled = false, Padding = new Thickness(12, 4, 12, 4), Margin = new Thickness(0, 0, 8, 0) };
        copy.ToolTip = "Copying comes in a later version. This screen only checks.";
        var close = new Button { Content = "Close", IsDefault = true, Padding = new Thickness(12, 4, 12, 4) };
        close.Click += (_, _) => w.Close();
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(0, 8, 0, 0) };
        buttons.Children.Add(save); buttons.Children.Add(copy); buttons.Children.Add(close);
        var grid = new Grid { Margin = new Thickness(12) };
        grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        grid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        Grid.SetRow(head, 0); Grid.SetRow(box, 1); Grid.SetRow(buttons, 2);
        grid.Children.Add(head); grid.Children.Add(box); grid.Children.Add(buttons);
        w.Content = grid;
        w.ShowDialog();
    }
}
