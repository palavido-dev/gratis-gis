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
    }

    // PasswordBox.Password cannot be bound, so hand it to the view model here.
    private void OnKeyChanged(object sender, RoutedEventArgs e)
    {
        if (DataContext is CatalogViewModel vm) vm.ApiKey = KeyBox.Password;
    }

    // ---- the row menu ----
    // Every route ends in OpenMenu: the row's "..." button, a right click, and the Menu key or Shift+F10.

    private void OpenMenu(UIElement target, PlacementMode placement)
    {
        ItemMenu.IsOpen = false;
        ItemMenu.PlacementTarget = target;
        ItemMenu.Placement = placement;
        ItemMenu.IsOpen = true;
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
        OpenMenu(ItemList, PlacementMode.MousePoint);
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
        else if (e.Key == Key.Enter && Keyboard.Modifiers == ModifierKeys.None && vm.PrimaryCommand.CanExecute(null))
        {
            vm.PrimaryCommand.Execute(null);
            e.Handled = true;
        }
    }

    private void OnAccountMenuClick(object sender, RoutedEventArgs e)
    {
        AccountMenu.IsOpen = false;
        AccountMenu.PlacementTarget = (UIElement)sender;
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
