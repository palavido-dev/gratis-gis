// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class ChoiceGuardTests
{
    [Fact]
    public void No_choices_hold_nothing_back() => Assert.Null(ChoiceGuard.Why(new LayerChoices(), "Parcels"));

    [Fact]
    public void A_datum_step_or_curve_yes_is_applied_or_harmless_and_holds_nothing_back()
    {
        var c = new LayerChoices { DatumStep = "x", CurvesAccepted = true, ZmDropped = true };
        Assert.Empty(ChoiceGuard.NotApplied(c));
    }

    [Fact]
    public void Each_choice_the_copy_does_not_apply_is_named()
    {
        var c = new LayerChoices { ZmKeptAsFields = true, SkipOversizeAttachments = true };
        c.Renames["a"] = "b"; c.LeaveOutFields.Add("x"); c.NumbersAsText.Add("n"); c.CutLongText.Add("t");
        c.EmptyNotANumber.Add("d"); c.DateZones["when"] = "UTC"; c.UsePortalList["list"] = true;
        Assert.Equal(9, ChoiceGuard.NotApplied(c).Count);
        Assert.Contains("stays off", ChoiceGuard.Why(c, "Parcels"));
    }
}
