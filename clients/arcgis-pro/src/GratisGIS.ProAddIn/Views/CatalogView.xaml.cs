// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;

namespace GratisGIS.ProAddIn;

public partial class CatalogView : UserControl
{
    public CatalogView()
    {
        // The theme brushes and shared styles must be in place before the XAML is built,
        // because the controls pick up their styles as they are created.
        Resources.MergedDictionaries.Add(Theme.Palette());
        Resources.MergedDictionaries.Add(new ResourceDictionary { Source = new Uri("/GratisGIS.ProAddIn;component/Views/GgStyles.xaml", UriKind.Relative) });
        InitializeComponent();
        foreach (var menu in new[] { ItemMenu, AccountMenu })
        {
            var m = menu;
            m.Opened += (_, _) => FocusFirstEntry(m);
            m.Closed += (_, _) =>
            {
                var back = _returnFocus; _returnFocus = null;
                // Only when focus was inside the menu: a click elsewhere (such as the search box) keeps its own focus.
                var inside = Keyboard.FocusedElement is DependencyObject focused && IsInside(focused, m.Child);
                if (inside) back?.Focus();
            };
            // A popup takes no keyboard focus by itself, so Escape is caught on its content.
            if (m.Child is UIElement content) content.PreviewKeyDown += (_, e) => { if (e.Key == Key.Escape) { m.IsOpen = false; e.Handled = true; } };
        }
    }

    // PasswordBox.Password cannot be bound, so hand it to the view model here.
    private void OnKeyChanged(object sender, RoutedEventArgs e)
    {
        if (DataContext is CatalogViewModel vm) vm.ApiKey = KeyBox.Password;
    }

    // ---- the row menu ----
    // Every route ends in OpenMenu: the row's "..." button, a right click, and the Menu key or Shift+F10.

    // Where focus goes back to when a menu closes: the button or row that opened it.
    private UIElement? _returnFocus;

    private static bool IsInside(DependencyObject node, DependencyObject? ancestor)
    {
        for (var d = node; d is not null; d = d is System.Windows.Media.Visual ? System.Windows.Media.VisualTreeHelper.GetParent(d) : LogicalTreeHelper.GetParent(d))
            if (ReferenceEquals(d, ancestor)) return true;
        return false;
    }

    private void OpenMenu(UIElement target, PlacementMode placement, UIElement? returnFocus = null)
    {
        ItemMenu.IsOpen = false;
        ItemMenu.PlacementTarget = target;
        ItemMenu.Placement = placement;
        _returnFocus = returnFocus ?? target;
        ItemMenu.IsOpen = true;
    }

    /// <summary>Puts keyboard focus on the first enabled entry once the popup is up, so Tab, the arrow keys, Enter and Escape all work.</summary>
    private static void FocusFirstEntry(Popup menu)
    {
        menu.Dispatcher.BeginInvoke(System.Windows.Threading.DispatcherPriority.Input, new Action(() =>
        {
            if (FirstEntry(menu.Child) is { } entry) { entry.Focus(); Keyboard.Focus(entry); }
        }));
    }

    private static Button? FirstEntry(DependencyObject? d)
    {
        if (d is null) return null;
        if (d is Button b && b.IsEnabled && b.IsVisible) return b;
        for (var i = 0; i < System.Windows.Media.VisualTreeHelper.GetChildrenCount(d); i++)
            if (FirstEntry(System.Windows.Media.VisualTreeHelper.GetChild(d, i)) is { } found) return found;
        return null;
    }

    private static ListBoxItem? RowAt(ItemsControl list, object? source) =>
        source is DependencyObject d ? ItemsControl.ContainerFromElement(list, d) as ListBoxItem : null;

    private void OnRowMenuClick(object sender, RoutedEventArgs e)
    {
        if (sender is not Button b || DataContext is not CatalogViewModel vm) return;
        if (b.DataContext is ItemRow row) vm.Selected = row; // the menu is for the row whose button was pressed
        OpenMenu(b, PlacementMode.Bottom);
        e.Handled = true; // the button is inside the row: do not also toggle the row
    }

    private void OnRowRightClick(object sender, MouseButtonEventArgs e)
    {
        if (RowAt(ItemList, e.OriginalSource) is not { } item || DataContext is not CatalogViewModel vm) return;
        if (item.DataContext is ItemRow row) vm.Selected = row;
        OpenMenu(ItemList, PlacementMode.MousePoint, item);
        e.Handled = true;
    }

    private void OnRowDoubleClick(object sender, MouseButtonEventArgs e)
    {
        // A double click on the "..." button is two menu clicks, not an action.
        if (e.OriginalSource is DependencyObject d && FindParent<Button>(d) is not null) return;
        if (RowAt(ItemList, e.OriginalSource) is null || DataContext is not CatalogViewModel vm) return;
        if (vm.PrimaryCommand.CanExecute(null)) vm.PrimaryCommand.Execute(null);
    }

    private void OnListKeyDown(object sender, KeyEventArgs e)
    {
        if (DataContext is not CatalogViewModel vm || vm.Selected is null) return;
        var menuKey = e.Key == Key.Apps || (e.Key == Key.F10 && Keyboard.Modifiers == ModifierKeys.Shift);
        if (menuKey && ItemList.ItemContainerGenerator.ContainerFromItem(vm.Selected) is ListBoxItem item)
        {
            OpenMenu(item, PlacementMode.Bottom);
            e.Handled = true;
        }
        // Enter on the row's "..." button opens that menu (the button handles it); it is not the row's main action.
        else if (e.Key == Key.Enter && Keyboard.Modifiers == ModifierKeys.None && Keyboard.FocusedElement is not Button && vm.PrimaryCommand.CanExecute(null))
        {
            vm.PrimaryCommand.Execute(null);
            e.Handled = true;
        }
    }

    private void OnAccountMenuClick(object sender, RoutedEventArgs e)
    {
        AccountMenu.IsOpen = false;
        AccountMenu.PlacementTarget = (UIElement)sender;
        _returnFocus = (UIElement)sender;
        AccountMenu.IsOpen = true;
    }

    private void OnAccountItemClick(object sender, RoutedEventArgs e) => AccountMenu.IsOpen = false;

    // The command on the entry runs as well; this only closes the menu.
    private void OnMenuItemClick(object sender, RoutedEventArgs e) => ItemMenu.IsOpen = false;

    private static T? FindParent<T>(DependencyObject d) where T : DependencyObject
    {
        for (var p = d; p is not null; p = System.Windows.Media.VisualTreeHelper.GetParent(p))
            if (p is T t) return t;
        return null;
    }
}
