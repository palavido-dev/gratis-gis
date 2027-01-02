// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: written from the Pro SDK reference without Pro to compile in.
using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Text;
using System.Windows.Input;
using ArcGIS.Desktop.Core;
using ArcGIS.Desktop.Framework;
using ArcGIS.Desktop.Framework.Contracts;
using ArcGIS.Desktop.Framework.Controls;
using ArcGIS.Desktop.Framework.Threading.Tasks;
using ArcGIS.Desktop.Mapping;
using GratisGIS.Client;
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
        CheckCommand = new RelayCommand(async () => await CheckAsync(), () => !Busy && !Accepting);
        SaveCommand = new RelayCommand(SaveReport, () => !Busy && Rows.Count > 0);
        Rows.CollectionChanged += (_, _) => { Accepting = false; NotifyPropertyChanged(nameof(HasRows)); NotifyPropertyChanged(nameof(Headline)); RefreshNotes(); };
        AcceptNotesCommand = new RelayCommand(() =>
        {
            ListedNotes.Clear(); _shown.Clear();
            foreach (var r in Rows)
            {
                var open = LayerStatus.OpenNotes(r.Result, r.Choices);
                if (open.Count == 0) continue;
                _shown.Add((r, r.Result, open.Select(k => k.Key).ToList()));
                foreach (var k in open) ListedNotes.Add(r.LayerName + ": " + k.Finding.Title);
            }
            Accepting = true;
        }, () => NoteCount > 0 && !Busy && !Accepting);
        // Only the notes that were on the list, and only while the layer still holds the same look, are accepted.
        ConfirmNotesCommand = new RelayCommand(() =>
        {
            foreach (var (row, result, keys) in _shown)
                if (Rows.Contains(row) && ReferenceEquals(row.Result, result)) LayerStatus.AcceptNotes(result, row.Choices, keys);
            Accepting = false;
            foreach (var r in Rows) r.ChoicesChanged();
            RefreshNotes();
        });
        CancelNotesCommand = new RelayCommand(() => Accepting = false);
    }

    public ObservableCollection<string> ListedNotes { get; } = new();
    private readonly List<(LayerRow Row, CheckResult Result, List<string> Keys)> _shown = new();
    public ICommand AcceptNotesCommand { get; }
    public ICommand ConfirmNotesCommand { get; }
    public ICommand CancelNotesCommand { get; }
    private bool _accepting; public bool Accepting { get => _accepting; private set { SetProperty(ref _accepting, value); NotifyPropertyChanged(nameof(NotAccepting)); CommandManager.InvalidateRequerySuggested(); } }
    public bool NotAccepting => !_accepting;
    public int NoteCount => Rows.Sum(r => LayerStatus.OpenNotes(r.Result, r.Choices).Count);
    public string NotesButtonText => $"Accept notes ({NoteCount})";
    public bool HasNotes => NoteCount > 0;

    internal void RefreshNotes()
    {
        NotifyPropertyChanged(nameof(NoteCount)); NotifyPropertyChanged(nameof(NotesButtonText)); NotifyPropertyChanged(nameof(HasNotes));
        CommandManager.InvalidateRequerySuggested();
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
                    Rows.Add(Watch(await CheckOneAsync(layer, _source.Progressor, null)));
                }
            }
            catch (OperationCanceledException) { Status = "Check stopped. The layers above were checked; the rest were not. Nothing was changed."; }
            finally { dialog.Hide(); (_source as IDisposable)?.Dispose(); (dialog as IDisposable)?.Dispose(); _source = null; }
        }
        catch (Exception ex) { Status = "Could not check the layers: " + ex.Message; }
        finally { Busy = false; Refresh(); }
    }

    private async Task<LayerRow> CheckOneAsync(FeatureLayer layer, CancelableProgressor progressor, LayerChoices? keep)
    {
        try
        {
            var facts = await MoveCheckReader.ReadAsync(layer, progressor);
            facts = await WithCopiesAsync(facts, progressor.CancellationToken);
            facts = await WithPickListsAsync(facts, progressor.CancellationToken);
            // A new look starts with no choices: the data may have changed, so every earlier yes is asked again.
            var choices = keep ?? new LayerChoices();
            choices.KnownFields = facts.Fields.Select(f => f.Name).ToList();
            return new LayerRow(layer, MoveCheck.Evaluate(facts), choices, RecheckAsync);
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception ex)
        {
            // One layer that cannot be read must not hide the others. It shows as not checked, with the reason.
            return new LayerRow(layer, new CheckResult { Layer = layer.Name, Findings = new[] { new Finding("read-failed", Severity.Stop, "This layer could not be read", ex.Message, "Open the layer's properties and check its source.") } }, keep ?? new LayerChoices(), RecheckAsync);
        }
    }

    /// <summary>Asks the portal for copies already made from this layer's source. Read only. If it cannot be done the check says why and never says "none".</summary>
    private static async Task<LayerFacts> WithCopiesAsync(LayerFacts facts, CancellationToken ct)
    {
        var client = GratisModule.Current.Session.Client;
        IReadOnlyList<SourceMatch>? matches = null;
        if (client is not null && !string.IsNullOrWhiteSpace(facts.SourceIdentity))
            matches = await new SourceApi(client).TryFindAllAsync(facts.SourceIdentity!, ct);
        var (copies, why) = ExistingCopy.FromLookup(facts.SourceIdentity, client is not null, matches);
        return facts with { ExistingCopies = copies, CopiesNotLookedUpBecause = why };
    }

    /// <summary>
    /// Compares each coded domain with the portal's pick list of the same name. Read only. Any failure, or two lists with one name, leaves only that
    /// list "not compared" with the reason; a domain is never reported as new because the portal could not be asked.
    /// </summary>
    private static async Task<LayerFacts> WithPickListsAsync(LayerFacts facts, CancellationToken ct)
    {
        var coded = facts.Domains.Where(d => d.Kind == DomainKind.Coded).ToList();
        if (coded.Count == 0) return facts with { PortalListsCompared = true };
        var client = GratisModule.Current.Session.Client;
        if (client is null) return facts with { PortalListsCompared = false, PickListsNotComparedBecause = "You are not signed in to GratisGIS. Sign in, then press Check again." };
        var api = new PickListApi(client);
        var domains = new List<DomainFacts>();
        foreach (var d in facts.Domains)
        {
            if (d.Kind != DomainKind.Coded || d.Codes is null) { domains.Add(d); continue; }
            var found = await api.TryFindByNameAsync(d.Name, ct);
            var (compared, match) = PickListCompare.Compare(d.Name, d.Codes, found);
            // One list that cannot be matched is reported on its own. The other lists are still checked.
            if (!compared) { domains.Add(d with { NotComparedBecause = PickListCompare.WhyNot(d.Name, found) ?? "It could not be compared." }); continue; }
            domains.Add(d with { PortalList = match });
        }
        return facts with { Domains = domains, PortalListsCompared = true };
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
                var fresh = Watch(await CheckOneAsync(row.Layer, source.Progressor, null));
                var at = Rows.IndexOf(row);
                if (at >= 0) Rows[at] = fresh;
            }
            catch (OperationCanceledException) { Status = "Check stopped. Nothing was changed."; }
            finally { dialog.Hide(); (source as IDisposable)?.Dispose(); (dialog as IDisposable)?.Dispose(); }
        }
        finally { Busy = false; Refresh(); }
    }

    /// <summary>A choice in one layer changes the headline of the whole list.</summary>
    private LayerRow Watch(LayerRow row)
    {
        row.PropertyChanged += (_, e) => { if (e.PropertyName == nameof(LayerRow.State)) NotifyPropertyChanged(nameof(Headline)); };
        return row;
    }

    private void Refresh() { NotifyPropertyChanged(nameof(Headline)); NotifyPropertyChanged(nameof(HasRows)); CommandManager.InvalidateRequerySuggested(); }

    private void SaveReport()
    {
        var sb = new StringBuilder("Move to GratisGIS: check report\n\n").AppendLine(Headline).AppendLine();
        foreach (var r in Rows)
        {
            sb.AppendLine(r.LayerName + ": " + r.StateText).AppendLine(MoveCheckReport.ReportText(r.Result));
            var made = r.Choices.ReportLines();
            if (made.Count > 0)
            {
                sb.AppendLine("Choices made for this move (your layer and its geodatabase are not changed):");
                foreach (var l in made) sb.AppendLine("  " + l);
                sb.AppendLine();
            }
        }
        var dlg = new Microsoft.Win32.SaveFileDialog { FileName = "move-check.txt", Filter = "Text|*.txt" };
        if (dlg.ShowDialog() != true) return;
        try { File.WriteAllText(dlg.FileName, sb.ToString()); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            GgUi.Tell("Could not save the report", ex.Message);
        }
    }
}

/// <summary>One layer in the list.</summary>
internal sealed class LayerRow : INotifyPropertyChanged
{
    private readonly Func<LayerRow, Task> _recheck;
    private bool _copying;
    public event PropertyChangedEventHandler? PropertyChanged;
    private void Raise(string name) => PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(name));

    public LayerRow(FeatureLayer layer, CheckResult result, LayerChoices choices, Func<LayerRow, Task> recheck)
    {
        Layer = layer; Result = result; Choices = choices; _recheck = recheck;
        foreach (var f in result.Findings.Where(f => f.Severity != Severity.Info)) Issues.Add(new IssueRow(this, f));
        foreach (var f in result.Infos) Details.Add(f.Title);
        ShowLayerCommand = new RelayCommand(ShowLayer);
        CheckAgainCommand = new RelayCommand(async () => await _recheck(this));
        ProbeCommand = new RelayCommand(async () => await MoveProbe.RunAsync(this));
        CheckCopyCommand = new RelayCommand(async () => await MoveCopy.CheckAsync(this));
        SwitchCommand = new RelayCommand(async () => await ProSwitch.SwitchAsync(this));
        SwitchBackCommand = new RelayCommand(async () => await ProSwitch.SwitchBackAsync(this));
        // One copy at a time per layer: the flag is set before the first await, so a second press while the first is running does nothing.
        CopyCommand = new RelayCommand(async () =>
        {
            if (_copying) return;
            _copying = true; CommandManager.InvalidateRequerySuggested();
            try { await MoveCopy.RunAsync(this); }
            finally { _copying = false; CommandManager.InvalidateRequerySuggested(); }
        }, () => !_copying && MoveCopy.WhyNot(this) is null);
    }

    public FeatureLayer Layer { get; }
    public CheckResult Result { get; }
    public LayerChoices Choices { get; }
    public LayerState State => LayerStatus.Of(Result, Choices);
    public string LayerName => Result.Layer;
    public ObservableCollection<IssueRow> Issues { get; } = new();
    public ObservableCollection<string> Details { get; } = new();
    public bool HasIssues => Issues.Count > 0;
    public bool HasDetails => Details.Count > 0;
    public ICommand ShowLayerCommand { get; }
    public ICommand CheckAgainCommand { get; }
    public ICommand CopyCommand { get; }
    public ICommand ProbeCommand { get; }
    public ICommand CheckCopyCommand { get; }
    public ICommand SwitchCommand { get; }
    public ICommand SwitchBackCommand { get; }
    /// <summary>The copy button shows only when the move is switched on, and says why it is off when it is.</summary>
    public bool CopyShown => MoveSwitch.Gate.IsOn;
    public string? CopyWhyNot => MoveCopy.WhyNot(this);
    public bool ShowCopyWhyNot => CopyShown && CopyWhyNot is { Length: > 0 };

    /// <summary>A choice was recorded or taken back: every issue and the chip are read again.</summary>
    internal void ChoicesChanged()
    {
        foreach (var i in Issues) i.Reread();
        Raise(nameof(State)); Raise(nameof(StateText)); Raise(nameof(Tone)); Raise(nameof(AutomationName)); Raise(nameof(CopyWhyNot)); Raise(nameof(ShowCopyWhyNot));
    }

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
        catch (Exception) { GgUi.Tell("That layer is no longer in the map"); }
    }
}

/// <summary>A button that records one choice. Clicking one that loses data asks for a yes first.</summary>
internal sealed class OptionButton
{
    public OptionButton(string label, ICommand command) { Label = label; Command = command; }
    public string Label { get; }
    public ICommand Command { get; }
}

/// <summary>One thing the check found for a layer, in plain words, with the choices that settle it.</summary>
internal sealed class IssueRow : INotifyPropertyChanged
{
    private readonly LayerRow _owner;
    private readonly Finding _finding;
    private FixOption? _pending;
    public event PropertyChangedEventHandler? PropertyChanged;
    private void Raise(string name) => PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(name));

    public IssueRow(LayerRow owner, Finding f)
    {
        _owner = owner; _finding = f;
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
        HasTableButton = advice.Place == IssuePlace.AttributeTable;
        OpenTableCommand = new RelayCommand(() =>
        {
            try { FrameworkApplication.Panes.OpenTablePane(owner.Layer, TableViewMode.eAllRecords); }
            catch (Exception) { GgUi.Tell("Could not open the table for that layer"); }
        });
        HasZones = f.Code == "date-zone" && f.Subject is not null;
        UseZoneCommand = new RelayCommand(() => { if (FixOptions.ForZone(_finding, SelectedZone) is { } z) Pick(z, null); }, () => SelectedZone.Length > 0);
        BuildOptions();
        ConfirmCommand = new RelayCommand(Confirm);
        CancelCommand = new RelayCommand(() => { _pending = null; Problem = ""; Reread(); });
        UndoCommand = new RelayCommand(() => { Problem = ""; FixOptions.Undo(_finding, _owner.Choices); _owner.ChoicesChanged(); });
        NoteText = f.Code == "definition-query" ? "Moving only the rows the map shows is not available in this version, so the rows the map hides are moved too." : "";
    }

    public string Title { get; }
    public string Detail { get; }
    public string Fix { get; }
    public string KindText { get; }
    public string NoteText { get; }
    public bool HasNote => NoteText.Length > 0;
    public bool HasKind => KindText.Length > 0;
    public bool HasFix => Fix.Length > 0 && !IsSettled;
    public bool HasTableButton { get; }
    public ICommand OpenTableCommand { get; }
    public ObservableCollection<OptionButton> Options { get; } = new();
    public ICommand ConfirmCommand { get; }
    public ICommand CancelCommand { get; }
    public ICommand UndoCommand { get; }

    public bool IsSettled => _owner.Choices.Settles(_finding);
    public bool ShowOptions => !IsSettled && _pending is null && Options.Count > 0;
    public bool HasPending => _pending is not null;
    public string PendingText => _pending is null ? "" : _pending.WhatItDoes;
    public string SettledText => IsSettled ? "Chosen for this move. Your layer is not changed." : "";
    private string _problem = "";
    public string Problem { get => _problem; private set { _problem = value; Raise(nameof(Problem)); Raise(nameof(HasProblem)); } }
    public bool HasProblem => _problem.Length > 0;

    /// <summary>The buttons are built again after every choice, so a rename button always shows the name it will record.</summary>
    private void BuildOptions()
    {
        Options.Clear();
        var all = FixOptions.For(_finding).Concat(FixOptions.ForDatum(_finding, _owner.Result.DatumOptions));
        foreach (var o in all)
        {
            var option = o;
            string? to = option.Id == "rename" ? FixOptions.RenameName(_finding, _owner.Choices) : null;
            var label = option.Id == "rename" ? FixOptions.RenameLabel(_finding, _owner.Choices) : option.Label;
            Options.Add(new OptionButton(label, new RelayCommand(() => Pick(option, to))));
        }
    }

    public bool HasZones { get; }
    public IReadOnlyList<string> ZoneList => FixOptions.AllZones;
    private string _selectedZone = "";
    /// <summary>Empty until the person picks one: no zone is ever pre-chosen.</summary>
    public string SelectedZone { get => _selectedZone; set { _selectedZone = value ?? ""; Raise(nameof(SelectedZone)); } }
    public ICommand UseZoneCommand { get; }
    public bool ShowZones => HasZones && !IsSettled && _pending is null;

    private string? _pendingName;

    private void Pick(FixOption o, string? renameTo)
    {
        _pendingName = renameTo;
        if (o.NeedsYes) { _pending = o; Reread(); return; }
        Apply(o);
    }

    private void Confirm() { if (_pending is { } o) { _pending = null; Apply(o); } }

    private void Apply(FixOption o)
    {
        Problem = FixOptions.Apply(_finding, o, _owner.Choices, _pendingName) ?? "";
        _owner.ChoicesChanged();
    }

    /// <summary>Read the state again after a choice anywhere in the layer.</summary>
    internal void Reread()
    {
        BuildOptions();
        Raise(nameof(ShowZones));
        Raise(nameof(Options));
        Raise(nameof(ShowOptions));
        foreach (var n in new[] { nameof(IsSettled), nameof(ShowOptions), nameof(HasPending), nameof(PendingText), nameof(SettledText), nameof(HasFix) }) Raise(n);
    }
}
