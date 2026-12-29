// SPDX-License-Identifier: AGPL-3.0-or-later
// UNVERIFIED against ArcGIS Pro: written from the Pro SDK reference without Pro to compile in.
using System.Text;
using GratisGIS.Client.Move;
using ProButton = ArcGIS.Desktop.Framework.Contracts.Button;

namespace GratisGIS.ProAddIn;

/// <summary>
/// "Check before moving" opens the Move pane (see MovePaneViewModel). Read only. Copying is not part of it.
/// </summary>
internal sealed class CheckBeforeMovingButton : ProButton
{
    protected override void OnClick() => MovePaneViewModel.Show();
}

internal static class MoveCheckReport
{
    public static string ReportText(CheckResult r)
    {
        var sb = new StringBuilder();
        void Section(string head, IEnumerable<Finding> items)
        {
            var list = items.ToList();
            if (list.Count == 0) return;
            sb.AppendLine(head).AppendLine();
            foreach (var f in list)
            {
                sb.AppendLine(f.Title).AppendLine("  " + f.Detail);
                if (f.Fix is not null) sb.AppendLine("  To fix: " + f.Fix);
                sb.AppendLine();
            }
        }
        Section("Stops: nothing is copied until these are dealt with", r.Stops);
        Section("Warnings: you accept these before the copy", r.Warnings);
        Section("Not checked in this version: the layer is not ready until these are", r.NotChecked);
        Section("What comes across", r.Infos);
        sb.AppendLine(MoveCheckReader.ConnectionNote);
        return sb.ToString();
    }
}
