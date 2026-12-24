// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: written from the Pro SDK reference without Pro to compile in.
using System.Collections.ObjectModel;
using System.Diagnostics;
using System.Text.Json;
using System.Windows.Input;
using ArcGIS.Desktop.Core;
using ArcGIS.Desktop.Framework;
using ArcGIS.Desktop.Framework.Contracts;
using ArcGIS.Desktop.Framework.Threading.Tasks;
using ArcGIS.Desktop.Mapping;
using GratisGIS.Client;

namespace GratisGIS.ProAddIn;

/// <summary>The GratisGIS Catalog pane: sign in, browse, search, add to the active map.</summary>
internal sealed class CatalogViewModel : DockPane
{
    private const string PaneId = "GratisGIS_Catalog";
    private PortalSession Session => GratisModule.Current.Session;
    private CancellationTokenSource? _cts;

    public CatalogViewModel()
    {
        Session.Changed += () => { NotifyPropertyChanged(nameof(IsSignedIn)); NotifyPropertyChanged(nameof(IsSignedOut)); NotifyPropertyChanged(nameof(Heading)); };
        PortalAddress = PortalSession.LastPortalUrl ?? "";
        SignInCommand = new RelayCommand(async () => await RunAsync(SignInAsync), () => !Busy && PortalAddress.Trim().Length > 0);
        SignInKeyCommand = new RelayCommand(async () => await RunAsync(SignInWithKeyAsync), () => !Busy && PortalAddress.Trim().Length > 0 && ApiKey.Trim().Length > 0);
        SearchCommand = new RelayCommand(async () => await RunAsync(_ => SearchAsync(null)), () => IsSignedIn && !Busy);
        MoreCommand = new RelayCommand(async () => await RunAsync(_ => SearchAsync(_next)), () => IsSignedIn && !Busy && _next is not null);
        AddCommand = new RelayCommand(async () => await RunAsync(AddSelectedAsync), () => IsSignedIn && !Busy && Selected is { IsDataLayer: true });
        OpenCommand = new RelayCommand(() => { if (Selected is { } s && Session.PortalUrl is { } u) Process.Start(new ProcessStartInfo($"{u}/items/{s.Id}") { UseShellExecute = true }); }, () => Selected is not null);
        CancelCommand = new RelayCommand(() => _cts?.Cancel(), () => Busy);
        _ = ResumeAsync();
    }

    public static void Show() => FrameworkApplication.DockPaneManager.Find(PaneId)?.Activate();

    // ---- state ----
    private string _portalAddress = ""; public string PortalAddress { get => _portalAddress; set { SetProperty(ref _portalAddress, value); Refresh(); } }
    private string _apiKey = ""; public string ApiKey { get => _apiKey; set { SetProperty(ref _apiKey, value); Refresh(); } }
    private string _query = ""; public string Query { get => _query; set => SetProperty(ref _query, value); }
    private string _status = ""; public string Status { get => _status; private set => SetProperty(ref _status, value); }
    private bool _keyOpen; public bool KeyOptionOpen { get => _keyOpen; set => SetProperty(ref _keyOpen, value); }
    private bool _busy; public bool Busy { get => _busy; private set { SetProperty(ref _busy, value); Refresh(); } }
    private ItemSummary? _selected; public ItemSummary? Selected { get => _selected; set { SetProperty(ref _selected, value); Refresh(); } }
    private bool _onlyMine; public bool OnlyMine { get => _onlyMine; set => SetProperty(ref _onlyMine, value); }
    private bool _maps; public bool IncludeMaps { get => _maps; set => SetProperty(ref _maps, value); }

    public bool IsSignedIn => Session.IsSignedIn;
    public bool IsSignedOut => !Session.IsSignedIn;
    public string Heading => Session.IsSignedIn ? $"{Session.Info?.Name}  ({Session.Username})" : "GratisGIS";
    public ObservableCollection<ItemSummary> Items { get; } = new();

    public ICommand SignInCommand { get; }
    public ICommand SignInKeyCommand { get; }
    public ICommand SearchCommand { get; }
    public ICommand MoreCommand { get; }
    public ICommand AddCommand { get; }
    public ICommand OpenCommand { get; }
    public ICommand CancelCommand { get; }

    private string? _next;
    private string? _myId;

    private void Refresh() => CommandManager.InvalidateRequerySuggested();

    // ---- actions ----
    private async Task RunAsync(Func<CancellationToken, Task> work)
    {
        _cts = new CancellationTokenSource();
        Busy = true;
        try { await work(_cts.Token); }
        catch (OperationCanceledException) { Status = "Cancelled."; }
        catch (PortalException ex) { Status = ex.Message; if (ex.ClientNotAllowed) KeyOptionOpen = true; }
        catch (Exception ex) { Status = "Something went wrong: " + ex.Message; }
        finally { Busy = false; }
    }

    private async Task ResumeAsync()
    {
        if (string.IsNullOrWhiteSpace(PortalAddress)) return;
        if (await Session.TryResumeAsync(PortalAddress)) await RunAsync(ct => SearchAsync(null, ct));
    }

    private async Task SignInAsync(CancellationToken ct)
    {
        Status = "Finish signing in in your browser...";
        await Session.SignInWithBrowserAsync(PortalAddress, ct);
        await SearchAsync(null, ct);
    }

    private async Task SignInWithKeyAsync(CancellationToken ct)
    {
        await Session.SignInWithApiKeyAsync(PortalAddress, ApiKey, ct);
        ApiKey = "";
        await SearchAsync(null, ct);
    }

    private Task SearchAsync(string? cursor) => SearchAsync(cursor, _cts?.Token ?? default);

    private async Task SearchAsync(string? cursor, CancellationToken ct)
    {
        var client = Session.Client ?? throw new PortalException("You are not signed in.");
        Status = "Searching...";
        string? owner = null;
        if (OnlyMine) owner = _myId ??= (await new UsersApi(client).MeAsync(ct)).Id;
        var types = IncludeMaps ? new[] { "data_layer", "map" } : new[] { "data_layer" };
        var page = await new ItemsApi(client).ListAsync(Query, types, owner, null, 50, cursor, ct);
        if (cursor is null) Items.Clear();
        foreach (var i in page.Items) Items.Add(i);
        _next = page.NextCursor;
        Status = Items.Count == 0 ? "Nothing found." : $"{Items.Count} shown{(_next is null ? "" : ", more available")}.";
    }

    private async Task AddSelectedAsync(CancellationToken ct)
    {
        var item = Selected!;
        var client = Session.Client!;
        var portal = Session.PortalUrl!;
        var detail = await new ItemsApi(client).GetAsync(item.Id, ct);
        var layers = LayerTitles(detail);
        Status = $"Adding {item.Title}...";
        await QueuedTask.Run(() =>
        {
            var map = MapView.Active?.Map ?? throw new PortalException("Open a map first, then add the layer.");
            for (var i = 0; i < layers.Count; i++)
            {
                // A plain URL: no token in the project file. Pro asks for a sign-in the first time.
                var url = FeatureServer.LayerUrl(portal, item.Id, item.Title, i);
                var name = layers.Count == 1 ? item.Title : $"{item.Title} - {layers[i]}";
                LayerFactory.Instance.CreateLayer<FeatureLayer>(new FeatureLayerCreationParams(new Uri(url)) { Name = name }, map);
            }
        });
        Status = $"Added {item.Title} to the map. If Pro asks you to sign in, use your user name ({Session.Username}) and a personal API key as the password.";
    }

    /// <summary>Layer titles inside a data layer item, in the order the FeatureServer numbers them.</summary>
    internal static List<string> LayerTitles(JsonElement item)
    {
        var titles = new List<string>();
        if (item.TryGetProperty("data", out var d) && d.ValueKind == JsonValueKind.Object &&
            d.TryGetProperty("layers", out var arr) && arr.ValueKind == JsonValueKind.Array)
            foreach (var l in arr.EnumerateArray())
                titles.Add(l.TryGetProperty("title", out var t) && t.GetString() is { Length: > 0 } s ? s : (l.TryGetProperty("id", out var id) ? id.GetString() ?? "layer" : "layer"));
        if (titles.Count == 0) titles.Add("layer");
        return titles;
    }
}
