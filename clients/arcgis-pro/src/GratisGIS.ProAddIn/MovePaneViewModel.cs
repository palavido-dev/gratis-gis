// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: written from the Pro SDK reference without Pro to compile in.
using System.Collections.ObjectModel;
using System.Text;
using System.Windows.Input;
using ArcGIS.Desktop.Core;
using ArcGIS.Desktop.Framework;
using ArcGIS.Desktop.Framework.Contracts;
using ArcGIS.Desktop.Framework.Controls;
using ArcGIS.Desktop.Framework.Threading.Tasks;
using ArcGIS.Desktop.Mapping;
using GratisGIS.Client.Move;
using ProMessageBox = ArcGIS.Desktop.Framework.Dialogs.MessageBox;

namespace GratisGIS.ProAddIn;

/// <summary>
/// The "Move to GratisGIS" pane: checks the whole map or the selected layers, lists every layer with a plain status, and under each
/// layer what stands in the way. Read only. Nothing here changes a layer, a geodatabase or the portal. The rules and the wording of
/// what each finding allows are in <see cref="IssueAdvice"/> and <see cref="LayerStatus"/>, tested without Pro.
/// </summary>
internal sealed class MovePaneViewModel : DockPane
{
    private const string PaneId = "GratisGIS_MovePane";
    private CancelableProgressorSource? _source;

    public MovePaneViewModel()
    {
        CheckCommand = new RelayCommand(async () => await CheckAsync(), () => !Busy);
        SaveCommand = new RelayCommand(SaveReport, () => !Busy && Rows.Count > 0);
        Rows.CollectionChanged += (_, _) => { NotifyPropertyChanged(nameof(HasRows)); NotifyPropertyChanged(nameof(Headline)); };
    }

    public static void Show() => FrameworkApplication.DockPaneManager.Find(PaneId)?.Activate();

    public ObservableCollection<LayerRow> Rows { get; } = new();
    public bool HasRows => Rows.Count > 0;
    public ICommand CheckCommand { get; }
    public ICommand SaveCommand { get; }

    private bool _wholeMap = true;
    public bool WholeMap { get => _wholeMap; set { SetProperty(ref _wholeMap, value); NotifyPropertyChanged(nameof(SelectedOnly)); } }
    public bool SelectedOnly { get => !_wholeMap; set { WholeMap = !value; } }

    private bool _busy; public bool Busy { get => _busy; private set { SetProperty(ref _busy, value); NotifyPropertyChanged(nameof(NotBusy)); } }
    public bool NotBusy => !_busy;
    private string _status = ""; public string Status { get => _status; private set { SetProperty(ref _status, value); NotifyPropertyChanged(nameof(HasStatus)); } }
    public bool HasStatus => _status.Length > 0;

    public string Headline => Rows.Count == 0 ? "" : LayerStatus.MapHeadline(Rows.Select(r => r.State).ToList());

    private async Task CheckAsync()
    {
        var view = MapView.Active;
        if (view is null) { Status = "Open a map first."; return; }
        Busy = true; Status = "";
        try
        {
            List<FeatureLayer> layers;
            if (WholeMap) layers = await QueuedTask.Run(() => view.Map.GetLayersAsFlattenedList().OfType<FeatureLayer>().ToList());
            else layers = view.GetSelectedLayers().OfType<FeatureLayer>().ToList();
            if (layers.Count == 0)
            {
                Status = WholeMap ? "This map has no feature layers to check." : "Select one or more feature layers in the Contents pane first.";
                return;
            }
            Rows.Clear();
            // A big layer takes a long while: one progress box for the whole run, with Cancel. A cancel keeps the layers already checked.
            var dialog = new ProgressDialog("Checking layers", "Check stopped. Nothing was changed.", 100, true);
            _source = new CancelableProgressorSource(dialog);
            dialog.Show();
            try
            {
                var n = 0;
                foreach (var layer in layers)
                {
                    n++;
                    _source.Progressor.Message = $"Checking {layer.Name} ({n} of {layers.Count})";
                    Rows.Add(await CheckOneAsync(layer, _source.Progressor));
                }
            }
            catch (OperationCanceledException) { Status = "Check stopped. The layers above were checked; the rest were not. Nothing was changed."; }
            finally { dialog.Hide(); _source = null; }
        }
        catch (Exception ex) { Status = "Could not check the layers: " + ex.Message; }
        finally { Busy = false; Refresh(); }
    }

    private async Task<LayerRow> CheckOneAsync(FeatureLayer layer, CancelableProgressor progressor)
    {
        try
        {
            var facts = await MoveCheckReader.ReadAsync(layer, progressor);
            return new LayerRow(layer, MoveCheck.Evaluate(facts), RecheckAsync);
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception ex)
        {
            // One layer that cannot be read must not hide the others. It shows as not checked, with the reason.
            return new LayerRow(layer, new CheckResult { Layer = layer.Name, Findings = new[] { new Finding("read-failed", Severity.Stop, "This layer could not be read", ex.Message, "Open the layer's properties and check its source.") } }, RecheckAsync);
        }
    }

    /// <summary>One layer again, in place, after the person changed something.</summary>
    private async Task RecheckAsync(LayerRow row)
    {
        if (Busy) return;
        Busy = true; Status = "";
        try
        {
            var dialog = new ProgressDialog("Checking " + row.LayerName, "Check stopped. Nothing was changed.", 100, true);
            var source = new CancelableProgressorSource(dialog);
            dialog.Show();
            try
            {
                var fresh = await CheckOneAsync(row.Layer, source.Progressor);
                var at = Rows.IndexOf(row);
                if (at >= 0) Rows[at] = fresh;
            }
            catch (OperationCanceledException) { Status = "Check stopped. Nothing was changed."; }
            finally { dialog.Hide(); }
        }
        finally { Busy = false; Refresh(); }
    }

    private void Refresh() { NotifyPropertyChanged(nameof(Headline)); NotifyPropertyChanged(nameof(HasRows)); CommandManager.InvalidateRequerySuggested(); }

    private void SaveReport()
    {
        var sb = new StringBuilder("Move to GratisGIS: check report\n\n").AppendLine(Headline).AppendLine();
        foreach (var r in Rows) sb.AppendLine(r.LayerName + ": " + r.StateText).AppendLine(MoveCheckReport.ReportText(r.Result)).AppendLine();
        var dlg = new Microsoft.Win32.SaveFileDialog { FileName = "move-check.txt", Filter = "Text|*.txt" };
        if (dlg.ShowDialog() != true) return;
        try { File.WriteAllText(dlg.FileName, sb.ToString()); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            ProMessageBox.Show("Could not save the report: " + ex.Message, "GratisGIS");
        }
    }
}

/// <summary>One layer in the list.</summary>
internal sealed class LayerRow
{
    private readonly Func<LayerRow, Task> _recheck;

    public LayerRow(FeatureLayer layer, CheckResult result, Func<LayerRow, Task> recheck)
    {
        Layer = layer; Result = result; _recheck = recheck;
        State = LayerStatus.Of(result);
        foreach (var f in result.Findings.Where(f => f.Severity != Severity.Info)) Issues.Add(new IssueRow(layer, f));
        foreach (var f in result.Infos) Details.Add(f.Title);
        ShowLayerCommand = new RelayCommand(ShowLayer);
        CheckAgainCommand = new RelayCommand(async () => await _recheck(this));
    }

    public FeatureLayer Layer { get; }
    public CheckResult Result { get; }
    public LayerState State { get; }
    public string LayerName => Result.Layer;
    public ObservableCollection<IssueRow> Issues { get; } = new();
    public ObservableCollection<string> Details { get; } = new();
    public bool HasIssues => Issues.Count > 0;
    public bool HasDetails => Details.Count > 0;
    public ICommand ShowLayerCommand { get; }
    public ICommand CheckAgainCommand { get; }

    /// <summary>The words and the look of the status chip. The word is always there, so the colour never carries the meaning alone.</summary>
    public string StateText => State switch
    {
        LayerState.Ready => "\u2713 Ready",
        LayerState.ReadyWithNotes => "\u2713 Ready, with notes",
        LayerState.NeedsChoice => "\u2715 Your choice",
        LayerState.NeedsYou => "\u2715 You fix this",
        _ => "! Could not check",
    };
    public string Tone => State switch
    {
        LayerState.Ready => "ok",
        LayerState.ReadyWithNotes => "ok",
        LayerState.CouldNotCheck => "warn",
        _ => "stop",
    };
    public string AutomationName => $"{LayerName}, {StateText}";

    private void ShowLayer()
    {
        try { MapView.Active?.SelectLayers(new List<Layer> { Layer }); }
        catch (Exception) { ProMessageBox.Show("That layer is no longer in the map.", "GratisGIS"); }
    }
}

/// <summary>One thing the check found for a layer, in plain words.</summary>
internal sealed class IssueRow
{
    public IssueRow(FeatureLayer layer, Finding f)
    {
        var advice = IssueAdvice.For(f);
        Title = f.Title; Detail = f.Detail; Fix = f.Fix ?? "";
        KindText = advice.Kind switch
        {
            FixKind.Choice => "Your choice",
            FixKind.Yes => "Needs your yes",
            FixKind.You => "You fix this",
            FixKind.Acknowledge => "Note",
            FixKind.NotChecked => "Not checked yet",
            _ => "",
        };
        // Only what works today gets a button. The fixes that change the move or the copy come with the next pieces.
        HasTableButton = advice.Place == IssuePlace.AttributeTable;
        OpenTableCommand = new RelayCommand(() =>
        {
            try { FrameworkApplication.Panes.OpenTablePane(layer, TableViewMode.eAllRecords); }
            catch (Exception) { ProMessageBox.Show("Could not open the table for that layer.", "GratisGIS"); }
        });
    }

    public string Title { get; }
    public string Detail { get; }
    public string Fix { get; }
    public string KindText { get; }
    public bool HasKind => KindText.Length > 0;
    public bool HasFix => Fix.Length > 0;
    public bool HasTableButton { get; }
    public ICommand OpenTableCommand { get; }
}
