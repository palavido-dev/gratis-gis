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
    public static async Task RunAsync(PortalSession session, ItemSummary item, string? myId)
    {
        var client = session.Client ?? throw new PortalException("You are not signed in.");
        var api = new SharingApi(client, myId);
        ItemSharing current;
        IReadOnlyList<GroupSummary> groups;
        string? groupsProblem = null;
        try { current = await api.GetAsync(item.Id, myId); }
        catch (PortalException ex) { ProMessageBox.Show("Could not read how this is shared: " + ex.Message, "GratisGIS"); return; }
        try { groups = await new GroupsApi(client).MineAsync(); }
        catch (PortalException ex) { groups = Array.Empty<GroupSummary>(); groupsProblem = "Your groups could not be read: " + ex.Message; }

        var win = new ProWindow { Title = "Sharing", Width = 440, SizeToContent = SizeToContent.Height, WindowStartupLocation = WindowStartupLocation.CenterOwner, Owner = FrameworkApplication.Current.MainWindow };
        win.Resources.MergedDictionaries.Add(Theme.Palette());
        win.Resources.MergedDictionaries.Add(new ResourceDictionary { Source = new Uri("/GratisGIS.ProAddIn;component/Views/GgStyles.xaml", UriKind.Relative) });
        Brush B(string key) => (Brush)win.FindResource("Gg." + key);
        win.Background = B("Bg");
        TextBlock Label(string text) => new() { Text = text, Foreground = B("Text2"), FontSize = 11, Margin = new Thickness(0, 10, 0, 3) };

        var levels = new[] { "private", "org", "public" };
        var radios = new[]
        {
            new RadioButton { Content = "Private: only you and people you share with", GroupName = "who" },
            new RadioButton { Content = "Your organization: everyone with a login in your organization", GroupName = "who" },
            new RadioButton { Content = "Public: anyone on the internet", GroupName = "who" },
        };
        var at = Array.FindIndex(levels, l => string.Equals(l, current.Access, StringComparison.OrdinalIgnoreCase));
        radios[at < 0 ? 0 : at].IsChecked = true;

        var boxes = new List<(GroupSummary Group, CheckBox Box)>();
        foreach (var g in groups)
        {
            // A TextBlock, not a string: a string content treats the first underscore as an access key.
            var box = new CheckBox { Content = new TextBlock { Text = g.Title + (current.Groups.Any(s => s.Expired && string.Equals(s.GroupId, g.Id, StringComparison.OrdinalIgnoreCase)) ? " (share has expired)" : ""), TextWrapping = TextWrapping.Wrap }, Margin = new Thickness(0, 2, 0, 0), IsChecked = current.Groups.Any(s => string.Equals(s.GroupId, g.Id, StringComparison.OrdinalIgnoreCase)) };
            System.Windows.Automation.AutomationProperties.SetName(box, "Share with " + g.Title);
            boxes.Add((g, box));
        }
        // When the portal does not show how it is shared now, nothing can be added either: sending a share could lower one that exists.
        if (!current.GroupsKnown) foreach (var (_, box) in boxes) box.IsEnabled = false;
        var msg = new TextBlock { TextWrapping = TextWrapping.Wrap, MinHeight = 18, Foreground = B("Text2"), Margin = new Thickness(0, 10, 0, 0) };
        var save = new WpfButton { Content = "Save", Style = (Style)win.FindResource("Gg.PrimaryButton"), IsDefault = true, Margin = new Thickness(0, 0, 8, 0) };
        var close = new WpfButton { Content = "Close", IsCancel = true };

        var form = new StackPanel { Margin = new Thickness(16, 6, 16, 12) };
        form.Children.Add(new TextBlock { Text = $"Sharing \"{item.Title}\"", FontSize = 15, FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 4, 0, 4), TextWrapping = TextWrapping.Wrap });
        form.Children.Add(Label("Who can see it"));
        foreach (var r in radios) form.Children.Add(r);
        form.Children.Add(Label("Groups"));
        if (groupsProblem is not null) form.Children.Add(new TextBlock { Text = groupsProblem, TextWrapping = TextWrapping.Wrap, Foreground = B("ErrBorder") });
        else if (boxes.Count == 0) form.Children.Add(new TextBlock { Text = "You are not in any groups.", Foreground = B("Text2") });
        foreach (var (_, box) in boxes) form.Children.Add(box);
        var hidden = current.Groups.Count(g => !boxes.Any(b => string.Equals(b.Group.Id, g.GroupId, StringComparison.OrdinalIgnoreCase)));
        if (current.GroupsKnown && hidden > 0)
            form.Children.Add(new TextBlock
            {
                Text = $"Also shared with {hidden} other group{(hidden == 1 ? "" : "s")} you are not in (or whose names could not be read). {(hidden == 1 ? "It is" : "They are")} not changed here.",
                TextWrapping = TextWrapping.Wrap, Foreground = B("Text2"), FontSize = 11, Margin = new Thickness(0, 6, 0, 0),
            });
        if (!current.GroupsKnown && boxes.Count > 0)
            form.Children.Add(new TextBlock
            {
                Text = "The portal does not show you how this is shared now, so the groups cannot be changed here. Only the owner or an administrator can change them.",
                TextWrapping = TextWrapping.Wrap, Foreground = B("Text2"), FontSize = 11, Margin = new Thickness(0, 6, 0, 0),
            });
        if (item.IsMap)
            form.Children.Add(new TextBlock
            {
                Text = "A group sees only the layers of a map that are also shared with it. Before it saves, the window asks about layers a group cannot open. The default answer is No, which leaves them as they are.",
                TextWrapping = TextWrapping.Wrap, Foreground = B("Text2"), FontSize = 11, Margin = new Thickness(0, 6, 0, 0),
            });
        form.Children.Add(msg);
        var root = new StackPanel();
        System.Windows.Documents.TextElement.SetForeground(root, B("Text"));
        root.Children.Add(form);
        root.Children.Add(new Border
        {
            Background = B("Bg2"), BorderBrush = B("Border"), BorderThickness = new Thickness(0, 1, 0, 0), Padding = new Thickness(16, 10, 16, 10),
            Child = new StackPanel { Orientation = System.Windows.Controls.Orientation.Horizontal, HorizontalAlignment = System.Windows.HorizontalAlignment.Right, Children = { save, close } },
        });
        win.Content = root;

        var names = groups.ToDictionary(g => g.Id, g => g.Title, StringComparer.OrdinalIgnoreCase);
        var state = current;
        save.Click += async (_, _) =>
        {
            save.IsEnabled = false;
            msg.Foreground = B("Text2"); msg.Text = "Saving...";
            try
            {
                var newAccess = levels[Math.Max(0, Array.FindIndex(radios, r => r.IsChecked == true))];
                var wanted = boxes.Where(b => b.Box.IsChecked == true).Select(b => b.Group.Id).ToList();
                // Nothing is taken away when the portal did not say what is shared now.
                var change = state.GroupsKnown
                    ? ShareChange.Plan(state.Groups, wanted, boxes.Select(b => b.Group.Id))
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
                            if (ProMessageBox.Show(SharingApi.ExistingLayerQuestion(name, missing), "GratisGIS", MessageBoxButton.YesNo, MessageBoxImage.Question, MessageBoxResult.No) == MessageBoxResult.Yes) openFor.Add(gid);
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

                try { state = await api.GetAsync(item.Id, myId); } catch (PortalException) { /* the saved state stays as it was shown */ }
                msg.Foreground = problems.Count == 0 ? B("Text2") : B("ErrBorder");
                msg.Text = problems.Count == 0
                    ? (lines.Count == 0 ? "Nothing changed." : string.Join("\n", lines))
                    : string.Join("\n", lines.Concat(problems.Select(p => "Not done: " + p)));
            }
            catch (PortalException ex) { msg.Foreground = B("ErrBorder"); msg.Text = ex.Message; }
            catch (Exception ex) { msg.Foreground = B("ErrBorder"); msg.Text = "Something went wrong: " + ex.Message; }
            finally { save.IsEnabled = true; }
        };
        win.ShowDialog();
    }
}
