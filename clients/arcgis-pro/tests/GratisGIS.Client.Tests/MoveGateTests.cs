// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class MoveGateTests
{
    [Fact]
    public void The_gate_is_off_by_default_and_a_setting_that_cannot_be_read_counts_as_off()
    {
        Assert.False(new MoveGate().IsOn);
        Assert.False(new MoveGate(() => throw new InvalidOperationException("no settings file")).IsOn);
        Assert.Throws<MoveNotEnabledException>(() => new MoveGate().Require());
        Assert.Throws<MoveNotEnabledException>(() => new MoveGate(() => throw new InvalidOperationException("no settings file")).Require());
        new MoveGate(() => true).Require();
    }

    [Fact]
    public void The_add_in_registers_no_button_that_copies_switches_or_repoints_a_real_layer()
    {
        var dir = AppContext.BaseDirectory;
        string? daml = null;
        for (var d = new DirectoryInfo(dir); d is not null; d = d.Parent)
        {
            var p = Path.Combine(d.FullName, "src", "GratisGIS.ProAddIn", "Config.daml");
            if (File.Exists(p)) { daml = p; break; }
        }
        Assert.NotNull(daml);
        var text = File.ReadAllText(daml!);
        foreach (var word in new[] { "Copy", "Switch", "Repoint", "Retire", "MoveToGratis" })
            Assert.DoesNotContain(word, text.Replace("CopyToClipboard", ""), StringComparison.Ordinal);
    }
}
