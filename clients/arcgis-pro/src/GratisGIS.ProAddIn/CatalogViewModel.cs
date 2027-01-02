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
        Session.Changed += () =>
        {
            NotifyPropertyChanged(nameof(IsSignedIn)); NotifyPropertyChanged(nameof(IsSignedOut)); NotifyPropertyChanged(nameof(CredentialHint));
            NotifyPropertyChanged(nameof(UserName)); NotifyPropertyChanged(nameof(SignOutLabel)); NotifyPropertyChanged(nameof(Initial)); NotifyPropertyChanged(nameof(PortalHost));
            if (!Session.IsSignedIn) { System.Windows.Application.Current?.Dispatcher.Invoke(() => { Items.Clear(); while (Scopes.Count > 3) Scopes.RemoveAt(Scopes.Count - 1); }); _searched = false; _addedOnce = false; Selected = null; Status = ""; _groupsFor = null; _scope = CatalogScope.Everything; NotifyPropertyChanged(nameof(Scope)); }
            Recount();
        };
        PortalAddress = PortalSession.LastPortalUrl ?? "";
        SignInCommand = new RelayCommand(async () => await RunAsync(SignInAsync), () => !Busy && PortalAddress.Trim().Length > 0);
        SignInKeyCommand = new RelayCommand(async () => await RunAsync(SignInWithKeyAsync), () => !Busy && PortalAddress.Trim().Length > 0 && ApiKey.Trim().Length > 0);
        SearchCommand = new RelayCommand(async () => await RunAsync(_ => SearchAsync(null)), () => IsSignedIn && !Busy);
        MoreCommand = new RelayCommand(async () => await RunAsync(_ => SearchAsync(_next)), () => IsSignedIn && !Busy && _next is not null);
        PrimaryCommand = new RelayCommand(async () => await RunAsync(IsMapSelected ? OpenMapAsync : AddSelectedAsync),
            () => IsSignedIn && !Busy && Selected is { Item.IsDataLayer: true } or { Item.IsMap: true });
        OpenCommand = new RelayCommand(() => { if (Selected is { } s && Session.PortalUrl is { } u) Process.Start(new ProcessStartInfo($"{u}/items/{s.Item.Id}") { UseShellExecute = true }); }, () => Selected is not null);
        SharingCommand = new RelayCommand(async () => await ShareSelectedAsync(), () => IsSignedIn && !Busy && Selected is not null);
        UpdateMapCommand = new RelayCommand(async () => { if (Selected is { Item.IsMap: true } r) await PublishMapButton.UpdateAsync(r.Item); }, () => IsSignedIn && !Busy && Selected is { Item.IsMap: true });
        UsageCommand = new RelayCommand(async () => await RunAsync(ShowUsageAsync), () => IsSignedIn && !Busy && Selected is { Item: { IsDataLayer: true } or { IsMap: true } });
        SignOutCommand = new RelayCommand(async () => await Session.SignOutAsync(), () => IsSignedIn);
        CancelCommand = new RelayCommand(() => _cts?.Cancel(), () => Busy);
        ClearSearchCommand = new RelayCommand(async () => { Query = ""; _scope = CatalogScope.Everything; NotifyPropertyChanged(nameof(Scope)); await RunAsync(_ => SearchAsync(null)); }, () => IsSignedIn && !Busy);
        _ = ResumeAsync();
    }

    public static void Show() => FrameworkApplication.DockPaneManager.Find(PaneId)?.Activate();

    // ---- state ----
    private string _portalAddress = ""; public string PortalAddress { get => _portalAddress; set { SetProperty(ref _portalAddress, value); Refresh(); } }
    private string _apiKey = ""; public string ApiKey { get => _apiKey; set { SetProperty(ref _apiKey, value); Refresh(); } }
    private string _query = ""; public string Query { get => _query; set => SetProperty(ref _query, value); }
    private string _status = ""; public string Status { get => _status; private set { SetProperty(ref _status, value); NotifyPropertyChanged(nameof(FooterNote)); } }
    private bool _keyOpen; public bool KeyOptionOpen { get => _keyOpen; set => SetProperty(ref _keyOpen, value); }
    private bool _busy; public bool Busy { get => _busy; private set { SetProperty(ref _busy, value); NotifyPropertyChanged(nameof(NotBusy)); Refresh(); } }
    private string _error = ""; public string ErrorText { get => _error; private set { SetProperty(ref _error, value); NotifyPropertyChanged(nameof(HasError)); } }
    public bool HasError => _error.Length > 0;
    private bool _searched; private bool _searching;
    public bool IsLoading => _searching;
    public bool ShowEmpty => _searched && !_searching && Items.Count == 0 && !HasError && IsSignedIn;
    public string EmptyTitle => string.IsNullOrWhiteSpace(Query) ? "Nothing here yet" : $"Nothing matches \"{Query.Trim()}\"";
    public string CountText => Items.Count == 0 ? "" : _next is null ? $"{Items.Count} shown" : $"{Items.Count} shown, more available";
    private void Recount()
    {
        NotifyPropertyChanged(nameof(IsLoading)); NotifyPropertyChanged(nameof(ShowEmpty));
        NotifyPropertyChanged(nameof(EmptyTitle)); NotifyPropertyChanged(nameof(CountText));
        NotifyPropertyChanged(nameof(HasMore)); NotifyPropertyChanged(nameof(FooterNote));
    }
    private ItemRow? _selected; public ItemRow? Selected { get => _selected; set { SetProperty(ref _selected, value); Refresh(); } }
    // A real click, the space bar and a screen reader all end here, so the list follows the two drop-downs without pressing Search.
    public ObservableCollection<CatalogScope> Scopes { get; } = new() { CatalogScope.Everything, CatalogScope.Mine, CatalogScope.SharedWithMe };
    private CatalogScope _scope = CatalogScope.Everything;
    public CatalogScope Scope { get => _scope; set { if (value is not null && SetProperty(ref _scope, value)) SearchAgain(); } }
    public IReadOnlyList<TypeChoice> TypeChoices => TypeChoice.All;
    private TypeChoice _type = TypeChoice.All[0];
    public TypeChoice TypeChoice { get => _type; set { if (value is not null && SetProperty(ref _type, value)) SearchAgain(); } }
    private string _groupsNote = ""; public string GroupsNote { get => _groupsNote; private set { SetProperty(ref _groupsNote, value); NotifyPropertyChanged(nameof(HasGroupsNote)); } }
    public bool HasGroupsNote => _groupsNote.Length > 0;
    private void SearchAgain()
    {
        // The two boxes are switched off while anything runs (see NotBusy), so this is never called mid-run:
        // nothing queues, nothing is cleared, and a cancelled or failed run is not followed by a search nobody asked for.
        if (!IsSignedIn || !_searched || Busy) return;
        _ = RunAsync(_ => SearchAsync(null));
    }
    public bool NotBusy => !_busy;

    public bool IsSignedIn => Session.IsSignedIn;
    public bool IsSignedOut => !Session.IsSignedIn;
    public string UserName => Session.Username ?? "";
    public string Initial => UserName.Length > 0 ? UserName.Substring(0, 1).ToUpperInvariant() : "?";
    public string PortalHost => Session.PortalUrl is { } u && Uri.TryCreate(u, UriKind.Absolute, out var uri) ? uri.Host : "";
    public ObservableCollection<ItemRow> Items { get; } = new();

    public ICommand SignInCommand { get; }
    public ICommand SignInKeyCommand { get; }
    public ICommand SearchCommand { get; }
    public ICommand MoreCommand { get; }
    /// <summary>The main action for the selected row: Add to map for a layer, Open in Pro for a map.</summary>
    public ICommand PrimaryCommand { get; }
    public ICommand OpenCommand { get; }
    public ICommand SharingCommand { get; }
    public ICommand UsageCommand { get; }
    public ICommand UpdateMapCommand { get; }
    public ICommand SignOutCommand { get; }
    /// <summary>The entry in the account menu: names who is being signed out.</summary>
    public string SignOutLabel => string.IsNullOrEmpty(Session.Username) ? "Sign out" : $"Sign out {Session.Username}";
    public ICommand CancelCommand { get; }
    public ICommand ClearSearchCommand { get; }

    private string? _next;
    private string? _myId;

    private async Task OpenMapAsync(CancellationToken ct)
    {
        if (Selected is not { } row) return;
        await OpenMapInPro.RunAsync(Session, row.Item, t => Status = t, ct);
        Status = "";
    }

    private async Task ShowUsageAsync(CancellationToken ct)
    {
        if (Selected is not { } row || Session.Client is not { } client) return;
        Status = $"Looking up what uses {row.Item.Title}...";
        var report = await new UsageApi(client).GetAsync(row.Item.Id, row.Item.IsMap, ct);
        Status = "";
        ArcGIS.Desktop.Framework.Dialogs.MessageBox.Show(report.Describe(row.Item.Title, row.Item.IsMap), "What uses this");
    }

    private async Task ShareSelectedAsync()
    {
        if (Selected is not { } row) return;
        try
        {
            var client = Session.Client;
            if (client is null) return;
            string? me = null;
            try { me = _myId ??= (await new UsersApi(client).MeAsync(default)).Id; } catch (PortalException) { /* without it the list of groups is shown as unknown, never as empty */ }
            await SharingDialog.RunAsync(Session, row.Item, me);
            await RunAsync(_ => SearchAsync(null));
        }
        catch (Exception ex) { ErrorText = "Something went wrong: " + ex.Message; }
    }

    private void Refresh()
    {
        CommandManager.InvalidateRequerySuggested();
        foreach (var n in new[] { nameof(CredentialHint), nameof(FooterNote), nameof(IsMapSelected), nameof(PrimaryLabel) }) NotifyPropertyChanged(n);
    }

    public bool IsMapSelected => Selected is { Item.IsMap: true };
    /// <summary>The first entry of an item's menu: what double-click does.</summary>
    public string PrimaryLabel => IsMapSelected ? "Open in Pro" : "Add to map";
    public bool HasMore => _next is not null;

    private bool _addedOnce;

    /// <summary>
    /// Said only when it is needed: a layer that is not shared with everyone, before Pro has been through its sign-in box once.
    /// A layer shared with everyone loads without it, and after one successful add Pro has remembered the sign-in.
    /// </summary>
    public string CredentialHint => IsSignedIn && !_addedOnce && !string.IsNullOrEmpty(Session.Username)
        && Selected is { Item: { IsDataLayer: true } i } && !string.Equals(i.Access, "public", StringComparison.OrdinalIgnoreCase)
        ? $"Pro may ask for a sign-in when it adds this layer: user name {Session.Username} and a personal API key as the password." : "";

    /// <summary>The one line under the list: what is happening or what to know, else the sign-in note when it applies.</summary>
    public string FooterNote => !_searching && Status.Length > 0 ? Status : CredentialHint;

    // ---- actions ----
    private async Task RunAsync(Func<CancellationToken, Task> work)
    {
        _cts = new CancellationTokenSource();
        Busy = true;
        ErrorText = "";
        try { await work(_cts.Token); }
        catch (OperationCanceledException) { Status = "Cancelled."; }
        catch (PortalException ex) { ErrorText = ex.Message; Status = ""; if (ex.ClientNotAllowed) KeyOptionOpen = true; }
        catch (Exception ex) { ErrorText = CatalogHints.ExplainAddFailure(ex.Message, Session.Username) ?? "Something went wrong: " + ex.Message; Status = ""; }
        finally { Busy = false; _searching = false; Recount(); }
    }

    private async Task ResumeAsync()
    {
        if (string.IsNullOrWhiteSpace(PortalAddress)) return;
        // GratisModule resumes a saved sign-in when Pro starts; here only fill the list if that worked.
        if (Session.IsSignedIn || await Session.TryResumeAsync(PortalAddress)) await RunAsync(ct => SearchAsync(null, ct));
    }

    private async Task SignInAsync(CancellationToken ct)
    {
        Status = $"Finish signing in in your browser. Pro waits up to {GratisGIS.Client.Auth.OAuthClient.Describe(PortalSession.SignInWait)}...";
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
        Status = $"Searching {PortalHost}...";
        _searching = true; Recount();
        if (cursor is null) await LoadGroupsAsync(client, ct);
        var page = await CatalogSearch.RunAsync(client, Scope, TypeChoice.Filter, Query, cursor,
            async c => _myId ??= (await new UsersApi(client).MeAsync(c)).Id, ct);
        if (cursor is null) Items.Clear();
        foreach (var i in page.Items) Items.Add(new ItemRow(i));
        _next = page.NextCursor;
        _searched = true; _searching = false;
        Status = page.Capped ? "Showing the newest 200 items shared with you." : "";
        Recount();
    }

    private string? _groupsFor;

    /// <summary>
    /// Puts the person's groups in the scope list, once for each sign-in. A failure leaves the three fixed choices and says so, and the list
    /// is never guessed. The chosen group stays chosen if it is still there.
    /// </summary>
    private async Task LoadGroupsAsync(PortalClient client, CancellationToken ct)
    {
        var key = Session.PortalUrl + "|" + Session.Username;
        if (_groupsFor == key) return;
        try
        {
            var groups = await new GroupsApi(client).MineAsync(ct);
            System.Windows.Application.Current?.Dispatcher.Invoke(() =>
            {
                while (Scopes.Count > 3) Scopes.RemoveAt(Scopes.Count - 1);
                foreach (var g in groups) Scopes.Add(CatalogScope.Group(g.Id, g.Title));
            });
            GroupsNote = groups.Count == 0 ? "You are not in any groups." : "";
            _groupsFor = key;
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception)
        {
            GroupsNote = "Your groups could not be read, so only the first three choices are shown.";
        }
    }

    /// <summary>True when the layer's data can be opened. A layer Pro made without a working sign-in has no feature class.</summary>
    internal static bool CanOpen(FeatureLayer layer)
    {
        try { using var fc = layer.GetFeatureClass(); return fc is not null; }
        catch (Exception) { return false; }
    }

    private async Task AddSelectedAsync(CancellationToken ct)
    {
        var item = Selected!.Item;
        var client = Session.Client!;
        var portal = Session.PortalUrl!;
        // The portal's own list of layers, each with the number Pro must use. Not the position in the item's list.
        var layers = await LayerNumbering.FetchAsync(client, item.Id, item.Title, ct);
        if (layers.Count == 0) throw new PortalException("This item has no layers to add.");
        Status = $"Adding {item.Title}...";
        var trialKey = SignInTrial.Enabled ? Session.TrialApiKey : null;
        var user = Session.Username;
        await QueuedTask.Run(() =>
        {
            var map = MapView.Active?.Map ?? throw new PortalException("Open a map first, then add the layer.");
            if (trialKey is not null && user is not null)
            {
                // TRIAL ONLY: open the service with the user name and key given in code, then make the layer from the table.
                var conn = new ArcGIS.Core.Data.ServiceConnectionProperties(new Uri(FeatureServer.ServiceUrl(portal, item.Id, item.Title)))
                {
                    User = user,
                    Password = trialKey,
                };
                using var gdb = new ArcGIS.Core.Data.Geodatabase(conn);
                foreach (var layer in layers)
                {
                    var table = gdb.OpenDataset<ArcGIS.Core.Data.FeatureClass>(layer.Number.ToString());
                    var tname = layers.Count == 1 ? item.Title : $"{item.Title} - {(layer.Name.Length > 0 ? layer.Name : "layer " + layer.Number)}";
                    LayerFactory.Instance.CreateLayer<FeatureLayer>(new FeatureLayerCreationParams(table) { Name = tname }, map);
                }
                return;
            }
            var created = new List<FeatureLayer>();
            foreach (var layer in layers)
            {
                // A plain URL: no token in the project file. Pro asks for a sign-in the first time.
                var url = FeatureServer.LayerUrl(portal, item.Id, item.Title, layer.Number);
                var name = layers.Count == 1 ? item.Title : $"{item.Title} - {(layer.Name.Length > 0 ? layer.Name : "layer " + layer.Number)}";
                var made = LayerFactory.Instance.CreateLayer<FeatureLayer>(new FeatureLayerCreationParams(new Uri(url)) { Name = name }, map);
                created.Add(made);
                // A cancelled or refused sign-in box leaves a layer in the map that cannot open. Take back everything this add made, so nothing half-added stays to be published.
                if (!CanOpen(made))
                {
                    foreach (var c in created) { try { map.RemoveLayer(c); } catch (Exception) { /* already gone */ } }
                    throw new PortalException($"Pro could not open \"{name}\", most likely because the sign-in box was cancelled or refused. Nothing was added to the map. Try again and sign in with your user name and a personal API key.");
                }
            }
        });
        if (trialKey is not null) { Status = $"TRIAL route: added {item.Title} with the user name and key given in code. Note whether Pro showed a sign-in box."; return; }
        _addedOnce = true;
        Status = $"Added {item.Title} to the map.";
        Refresh();
    }
}

/// <summary>One catalog row: the portal item plus what the list shows for it.</summary>
internal sealed class ItemRow
{
    public ItemRow(ItemSummary item) => Item = item;
    public ItemSummary Item { get; }
    public string Title => Item.Title;
    private string TypeName => Item.IsMap ? "Map" : Item.IsDataLayer ? "Data layer" : Item.Type;
    /// <summary>What a screen reader and UI Automation call the row: the title and the type, never the class name.</summary>
    public string AutomationName => CatalogHints.RowName(Item.Title, TypeName);
    /// <summary>The name a screen reader gives the row's "..." button.</summary>
    public string ActionsName => $"Actions for {Item.Title}";
    public override string ToString() => AutomationName;
    public string IconKey => Item.IsMap ? "map" : "feature";
    public string Subtitle
    {
        get
        {
            var type = TypeName;
            var parts = new List<string>();
            if (!string.IsNullOrEmpty(Item.OwnerName)) parts.Add(Item.OwnerName!);
            parts.Add(type);
            if (Item.UpdatedAt is { } u) parts.Add(u.ToLocalTime().ToString("d MMM yyyy"));
            return string.Join(" \u00b7 ", parts);
        }
    }
}
