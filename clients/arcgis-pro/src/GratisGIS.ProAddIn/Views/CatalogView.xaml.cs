// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Windows.Controls;

namespace GratisGIS.ProAddIn;

public partial class CatalogView : UserControl
{
    public CatalogView() => InitializeComponent();

    // PasswordBox.Password cannot be bound, so hand it to the view model here.
    private void OnKeyChanged(object sender, System.Windows.RoutedEventArgs e)
    {
        if (DataContext is CatalogViewModel vm) vm.ApiKey = KeyBox.Password;
    }
}
