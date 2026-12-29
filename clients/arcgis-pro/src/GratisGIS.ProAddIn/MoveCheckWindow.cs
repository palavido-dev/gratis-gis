// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: written from the Pro SDK reference without Pro to compile in.
using System.Text;
using System.Windows;
using System.Windows.Controls;
using ArcGIS.Desktop.Framework.Controls;
using ArcGIS.Desktop.Framework.Threading.Tasks;
using ArcGIS.Desktop.Mapping;
using GratisGIS.Client.Move;
using WpfGrid = System.Windows.Controls.Grid;
using ProButton = ArcGIS.Desktop.Framework.Contracts.Button;
using ProMessageBox = ArcGIS.Desktop.Framework.Dialogs.MessageBox;

namespace GratisGIS.ProAddIn;

/// <summary>
/// "Check before moving": reads the selected feature class and says what stops a move, what changes, what comes
/// across and what it could not check. Read only. Copying is not part of this screen: nothing here offers to copy.
/// </summary>
internal sealed class CheckBeforeMovingButton : ProButton
{
    protected override async void OnClick()
    {
        try
        {
            var layer = MapView.Active?.GetSelectedLayers().OfType<FeatureLayer>().FirstOrDefault();
            if (layer is null) { ProMessageBox.Show("Select a feature layer in the Contents pane first.", "GratisGIS"); return; }
            // A big layer takes a long while: show progress and let the person cancel. A cancelled check shows nothing partial.
            var dialog = new ProgressDialog("Checking " + layer.Name, "Check stopped. Nothing was changed.", 100, true);
            var source = new CancelableProgressorSource(dialog);
            LayerFacts facts;
            dialog.Show();
            try { facts = await MoveCheckReader.ReadAsync(layer, source.Progressor); }
            catch (OperationCanceledException) { ProMessageBox.Show("Check stopped. Nothing was changed.", "GratisGIS"); return; }
            finally { dialog.Hide(); }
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
        Section("Not checked in this version: the layer is not ready until these are", r.NotChecked);
        Section("What comes across", r.Infos);
        sb.AppendLine(MoveCheckReader.ConnectionNote);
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
            Text = result.Headline + " Nothing was changed.",
            FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 0, 8), TextWrapping = TextWrapping.Wrap,
        };
        var box = new TextBox
        {
            Text = text, IsReadOnly = true, TextWrapping = TextWrapping.Wrap, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
        };
        System.Windows.Automation.AutomationProperties.SetName(box, "Check results");
        var save = new Button { Content = "Save report", Padding = new Thickness(12, 4, 12, 4), Margin = new Thickness(0, 0, 8, 0) };
        save.Click += (_, _) =>
        {
            var dlg = new Microsoft.Win32.SaveFileDialog { FileName = "move-check.txt", Filter = "Text|*.txt" };
            if (dlg.ShowDialog() != true) return;
            try { File.WriteAllText(dlg.FileName, result.Heading + "\n\n" + result.Headline + "\n\n" + text); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                ProMessageBox.Show("Could not save the report: " + ex.Message, "GratisGIS");
            }
        };
        var close = new Button { Content = "Close", IsDefault = true, Padding = new Thickness(12, 4, 12, 4) };
        close.Click += (_, _) => w.Close();
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(0, 8, 0, 0) };
        buttons.Children.Add(save); buttons.Children.Add(close);
        var grid = new WpfGrid { Margin = new Thickness(12) };
        grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        grid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        WpfGrid.SetRow(head, 0); WpfGrid.SetRow(box, 1); WpfGrid.SetRow(buttons, 2);
        grid.Children.Add(head); grid.Children.Add(box); grid.Children.Add(buttons);
        w.Content = grid;
        w.ShowDialog();
    }
}
