// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: compiled only by the Windows build.
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using ArcGIS.Desktop.Framework;
using ArcGIS.Desktop.Framework.Controls;
using GratisGIS.Client;
using ProMessageBox = ArcGIS.Desktop.Framework.Dialogs.MessageBox;
using WpfButton = System.Windows.Controls.Button;

namespace GratisGIS.ProAddIn;

/// <summary>
/// Change who can see an item that is already on the portal: everyone, the organization, or named groups. Only the owner or an
/// organization admin can; the portal says no to anyone else and the window says what the portal said. Nothing in the item's data is touched.
/// </summary>
internal static class SharingDialog
{
    private static string SharePermission(string permission) => permission.ToLowerInvariant() switch { "view" or "" => "Can view", "edit" => "Can edit data", var p => "Can " + p };

    public static async Task RunAsync(PortalSession session, ItemSummary item, string? myId)
    {
        var client = session.Client ?? throw new PortalException("You are not signed in.");
        var api = new SharingApi(client, myId);
        ItemSharing current;
        IReadOnlyList<GroupSummary> groups;
        string? groupsProblem = null;
        try { current = await api.GetAsync(item.Id, myId); }
        catch (PortalException ex) { GgUi.Tell("Could not read how this is shared", ex.Message); return; }
        try { groups = await new GroupsApi(client).MineAsync(); }
        catch (PortalException ex) { groups = Array.Empty<GroupSummary>(); groupsProblem = "Your groups could not be read: " + ex.Message; }

        var win = GgUi.Window("Sharing", 460);
        Brush B(string key) => (Brush)win.FindResource("Gg." + key);

        var levels = new[] { "private", "org", "public" };
        // The same words as the portal's sharing page.
        var radios = new[]
        {
            new RadioButton { Content = new TextBlock { Text = "Private: only you and people you share with", TextWrapping = TextWrapping.Wrap }, GroupName = "who" },
            new RadioButton { Content = new TextBlock { Text = "Your organization: everyone with a login in your organization", TextWrapping = TextWrapping.Wrap }, GroupName = "who" },
            new RadioButton { Content = new TextBlock { Text = "Public: anyone on the internet", TextWrapping = TextWrapping.Wrap }, GroupName = "who" },
        };
        var at = Array.FindIndex(levels, l => string.Equals(l, current.Access, StringComparison.OrdinalIgnoreCase));
        radios[at < 0 ? 0 : at].IsChecked = true;

        // Only the groups that have access are listed. Any other group is found by typing its name, so a hundred groups cost no more room than three.
        var state = current;
        var byId = groups.ToDictionary(g => g.Id, g => g, StringComparer.OrdinalIgnoreCase);
        var selected = new List<string>();
        void ResetSelection()
        {
            selected.Clear();
            selected.AddRange(groups.Where(g => state.Groups.Any(x => string.Equals(x.GroupId, g.Id, StringComparison.OrdinalIgnoreCase))).OrderBy(g => g.Title, StringComparer.CurrentCultureIgnoreCase).Select(g => g.Id));
        }
        ResetSelection();

        var msg = new TextBlock { TextWrapping = TextWrapping.Wrap, MinHeight = 18, Margin = new Thickness(0, 10, 0, 0) };
        msg.SetResourceReference(TextBlock.ForegroundProperty, "Gg.Text2");
        var save = GgUi.Primary("Save");
        var close = GgUi.Secondary("Close", true);

        var form = new StackPanel { Margin = new Thickness(20, 20, 20, 8) };
        form.Children.Add(GgUi.Heading(item.Title));
        form.Children.Add(GgUi.Line("Who can see it", true, 14));
        foreach (var r in radios) { r.Margin = new Thickness(0, 4, 0, 0); form.Children.Add(r); }
        form.Children.Add(GgUi.Line("Groups", true, 14));
        var groupRows = new StackPanel { Margin = new Thickness(0, 4, 0, 0) };
        var search = new TextBox { Margin = new Thickness(0, 8, 0, 0) };
        System.Windows.Automation.AutomationProperties.SetName(search, "Add a group: type to search");
        var searchLabel = GgUi.Line("Add a group", true, 10);
        // The matches are a list: arrow keys move through it, Enter or a click adds the group.
        var results = new ListBox { Margin = new Thickness(0, 4, 0, 0), MaxHeight = 150, DisplayMemberPath = nameof(GroupSummary.Title), Visibility = Visibility.Collapsed };
        System.Windows.Automation.AutomationProperties.SetName(results, "Groups you can add");
        // A screen reader names each row from the row's data object, which reads as the record's text. Name it from the group's title.
        var rowStyle = new Style(typeof(ListBoxItem), win.TryFindResource(typeof(ListBoxItem)) as Style);
        rowStyle.Setters.Add(new Setter(System.Windows.Automation.AutomationProperties.NameProperty, new System.Windows.Data.Binding(nameof(GroupSummary.Title))));
        results.ItemContainerStyle = rowStyle;
        var resultsNote = GgUi.Line("", true, 2);
        resultsNote.Visibility = Visibility.Collapsed;
        if (groupsProblem is not null) form.Children.Add(GgUi.Banner(Tone.Stop, groupsProblem, 4));
        else form.Children.Add(groupRows);
        if (groupsProblem is null && groups.Count > 0)
        {
            form.Children.Add(searchLabel);
            form.Children.Add(search);
            form.Children.Add(results);
            form.Children.Add(resultsNote);
        }
        else if (groupsProblem is null) form.Children.Add(GgUi.Line("You are not in any groups.", true, 4));
        // When the portal does not show how it is shared now, nothing can be added either: sending a share could lower one that exists.
        if (!current.GroupsKnown) search.IsEnabled = false;

        void Rebuild()
        {
            groupRows.Children.Clear();
            if (selected.Count == 0 && groupsProblem is null) groupRows.Children.Add(GgUi.Line("Not shared with any of your groups.", true, 2));
            foreach (var id in selected)
            {
                var g = byId[id];
                var existing = state.Groups.FirstOrDefault(x => string.Equals(x.GroupId, id, StringComparison.OrdinalIgnoreCase));
                var row = new Grid { Margin = new Thickness(0, 3, 0, 3) };
                row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
                row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                var name = new TextBlock { Text = g.Title, TextTrimming = TextTrimming.CharacterEllipsis, ToolTip = g.Title };
                name.SetResourceReference(TextBlock.ForegroundProperty, "Gg.Text");
                var what = GgUi.Line(existing is null ? "Can view (not saved yet)" : existing.Expired ? "Share has expired" : SharePermission(existing.Permission), true, 0);
                what.Margin = new Thickness(10, 0, 10, 0);
                var remove = GgUi.Link("Remove");
                System.Windows.Automation.AutomationProperties.SetName(remove, "Remove " + g.Title);
                remove.IsEnabled = current.GroupsKnown;
                remove.Click += (_, _) => { selected.Remove(id); Rebuild(); };
                Grid.SetColumn(what, 1); Grid.SetColumn(remove, 2);
                row.Children.Add(name); row.Children.Add(what); row.Children.Add(remove);
                groupRows.Children.Add(row);
            }
            var hiddenCount = state.Groups.Count(x => !byId.ContainsKey(x.GroupId));
            if (state.GroupsKnown && hiddenCount > 0)
                groupRows.Children.Add(GgUi.Line($"Also shared with {hiddenCount} other group{(hiddenCount == 1 ? "" : "s")} you are not in. {(hiddenCount == 1 ? "It is" : "They are")} not changed here.", true, 6));
            if (!state.GroupsKnown && groups.Count > 0)
                groupRows.Children.Add(GgUi.Banner(Tone.Warn, "The portal does not show how this is shared now, so groups can't be changed here. Only the owner or an administrator can change them.", 6));

            var q = search.Text.Trim();
            var matches = groups.Where(g => !selected.Contains(g.Id, StringComparer.OrdinalIgnoreCase) && (q.Length == 0 || g.Title.Contains(q, StringComparison.CurrentCultureIgnoreCase)))
                .OrderBy(g => g.Title, StringComparer.CurrentCultureIgnoreCase).ToList();
            results.ItemsSource = matches.Take(6).ToList();
            results.Visibility = matches.Count > 0 && current.GroupsKnown ? Visibility.Visible : Visibility.Collapsed;
            results.IsEnabled = current.GroupsKnown;
            var more = matches.Count > 6 ? $"{matches.Count - 6} more. Keep typing to narrow the list." : matches.Count == 0 && q.Length > 0 ? "No group by that name." : "";
            resultsNote.Text = more;
            resultsNote.Visibility = more.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        }
        void AddGroup(GroupSummary? g)
        {
            if (g is null) return;
            selected.Add(g.Id);
            search.Text = "";
            Rebuild();
            search.Focus();
        }
        results.PreviewMouseLeftButtonUp += (_, e) =>
        {
            if (e.OriginalSource is DependencyObject src && ItemsControl.ContainerFromElement(results, src) is ListBoxItem li) AddGroup(li.DataContext as GroupSummary);
        };
        results.PreviewKeyDown += (_, e) =>
        {
            if (e.Key == System.Windows.Input.Key.Enter && results.SelectedItem is GroupSummary g) { AddGroup(g); e.Handled = true; }
        };
        search.PreviewKeyDown += (_, e) =>
        {
            if (e.Key == System.Windows.Input.Key.Down && results.Items.Count > 0)
            {
                results.SelectedIndex = 0;
                (results.ItemContainerGenerator.ContainerFromIndex(0) as ListBoxItem)?.Focus();
                e.Handled = true;
            }
            else if (e.Key == System.Windows.Input.Key.Enter)
            {
                // Enter here adds the top match. With no match it does nothing, and never falls through to Save.
                if (search.Text.Trim().Length > 0 && results.Items.Count > 0) AddGroup(results.Items[0] as GroupSummary);
                e.Handled = true;
            }
        };
        search.TextChanged += (_, _) => Rebuild();
        Rebuild();

        if (item.IsMap) form.Children.Add(GgUi.Details("A group sees only the layers of a map that are also shared with it. Before it saves, the window asks about layers a group cannot open. The default answer is No, which leaves them as they are.", "Details", 10));
        form.Children.Add(msg);

        // The buttons stay outside the scrolling part, so Save can always be reached however many groups there are.
        var scroll = new ScrollViewer { VerticalScrollBarVisibility = ScrollBarVisibility.Auto, Content = form, MaxHeight = 520 };
        var buttons = GgUi.Buttons(save, close);
        buttons.Margin = new Thickness(0);
        var footer = new Border { Padding = new Thickness(20, 6, 20, 16), Child = buttons };
        var root = new StackPanel();
        root.Children.Add(scroll);
        root.Children.Add(footer);
        win.Content = root;

        var names = groups.ToDictionary(g => g.Id, g => g.Title, StringComparer.OrdinalIgnoreCase);
        save.Click += async (_, _) =>
        {
            save.IsEnabled = false;
            msg.Foreground = B("Text2"); msg.Text = "Saving...";
            try
            {
                var newAccess = levels[Math.Max(0, Array.FindIndex(radios, r => r.IsChecked == true))];
                var wanted = selected.ToList();
                // Nothing is taken away when the portal did not say what is shared now.
                var change = state.GroupsKnown
                    ? ShareChange.Plan(state.Groups, wanted, groups.Select(g => g.Id))
                    : new ShareChange(wanted.ToList(), Array.Empty<string>());
                // Before anything changes: which layers the new groups cannot open, and whether to open them. The default answer is No.
                var openFor = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                var closedNow = new Dictionary<string, IReadOnlyList<UnreadableLayer>>(StringComparer.OrdinalIgnoreCase);
                var checkProblems = new List<string>();
                if (item.IsMap)
                    foreach (var gid in change.Add)
                    {
                        var name = names.TryGetValue(gid, out var nm) ? nm : "the group";
                        try
                        {
                            var missing = await api.UnreadableByGroupAsync(item.Id, gid);
                            if (missing.Count == 0) continue;
                            closedNow[gid] = missing;
                            { var ask = SharingApi.ExistingLayerAsk(name, missing); if (GgUi.Ask(ask.Heading, ask.Line, ask.Details, ask.Yes, ask.No)) openFor.Add(gid); }
                        }
                        catch (PortalException ex) { checkProblems.Add($"Could not check the layers for {name}: {ex.Message}"); }
                    }
                var result = await api.ApplyAsync(item.Id, state.Access, newAccess, change, names);
                var lines = new List<string>(result.Done);
                var problems = result.Failed.Select(f => $"{f.What}: {f.Why}").ToList();
                problems.AddRange(checkProblems);
                foreach (var (gid, missing) in closedNow)
                {
                    var name = names.TryGetValue(gid, out var nm) ? nm : "the group";
                    if (result.Failed.Any(f => f.What == "Share with " + name)) continue;
                    if (!openFor.Contains(gid)) { lines.Add("Left as they were, as you chose: " + SharingApi.UnreadableNote(name, missing)); continue; }
                    foreach (var layer in missing)
                    {
                        var r2 = await api.ApplyAsync(layer.Id, "", "", new ShareChange(new[] { gid }, Array.Empty<string>()), names);
                        problems.AddRange(r2.Failed.Select(f => $"{layer.Title}: {f.Why}"));
                        if (r2.AllDone) lines.Add($"Shared {layer.Title} with {name}");
                    }
                }

                if (item.IsMap && !string.Equals(newAccess, "private", StringComparison.OrdinalIgnoreCase))
                    problems.AddRange((await api.AccessLinesAsync(item.Id, newAccess)).Select(l => l.StartsWith("Not done: ", StringComparison.Ordinal) ? l.Substring("Not done: ".Length) : l));

                try { state = await api.GetAsync(item.Id, myId); ResetSelection(); Rebuild(); } catch (PortalException) { /* the saved state stays as it was shown */ }
                msg.Foreground = problems.Count == 0 ? B("Text2") : B("ErrBorder");
                msg.Text = problems.Count == 0
                    ? (lines.Count == 0 ? "Nothing changed." : string.Join("\n", lines))
                    : string.Join("\n", lines.Concat(problems.Select(p => "Not done: " + p)));
            }
            catch (PortalException ex) { msg.Foreground = B("ErrBorder"); msg.Text = ex.Message; }
            catch (Exception ex) { msg.Foreground = B("ErrBorder"); msg.Text = "Something went wrong: " + ex.Message; }
            finally { save.IsEnabled = true; }
        };
        // Closing with changes that were not saved asks first. The safe answer is to keep editing.
        bool Dirty()
        {
            var saved = groups.Where(g => state.Groups.Any(x => string.Equals(x.GroupId, g.Id, StringComparison.OrdinalIgnoreCase))).Select(g => g.Id).ToHashSet(StringComparer.OrdinalIgnoreCase);
            // An access word the window does not know was shown as Private, so it only counts as changed when the person picked something else.
            if (Math.Max(0, Array.FindIndex(radios, r => r.IsChecked == true)) != Math.Max(0, Array.FindIndex(levels, l => string.Equals(l, state.Access, StringComparison.OrdinalIgnoreCase)))) return true;
            return !saved.SetEquals(selected);
        }
        var askedToClose = false;
        win.Closing += (_, e) =>
        {
            if (askedToClose || !Dirty()) return;
            if (!GgUi.Ask("Close without saving?", "You changed who this is shared with.", null, "Close without saving", "Keep editing")) e.Cancel = true;
            else askedToClose = true;
        };
        win.ShowDialog();
    }
}
