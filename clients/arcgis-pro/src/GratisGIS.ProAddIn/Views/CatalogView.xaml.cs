// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Windows;
using System.Windows.Controls;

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
}
