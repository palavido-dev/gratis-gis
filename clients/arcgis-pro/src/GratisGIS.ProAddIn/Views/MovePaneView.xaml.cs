// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Windows;
using System.Windows.Controls;

namespace GratisGIS.ProAddIn;

public partial class MovePaneView : UserControl
{
    public MovePaneView()
    {
        // The theme brushes and shared styles must be in place before the XAML is built.
        Resources.MergedDictionaries.Add(Theme.Palette());
        Resources.MergedDictionaries.Add(new ResourceDictionary { Source = new Uri("/GratisGIS.ProAddIn;component/Views/GgStyles.xaml", UriKind.Relative) });
        InitializeComponent();
    }
}
