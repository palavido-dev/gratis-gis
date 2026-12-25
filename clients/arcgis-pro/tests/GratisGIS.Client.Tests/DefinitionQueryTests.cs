// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class DefinitionQueryTests
{
    [Fact]
    public void No_query_is_a_filter_with_no_clauses()
    {
        Assert.Empty(DefinitionQueryTranslator.Translate(null).Filter!.Clauses);
        Assert.Empty(DefinitionQueryTranslator.Translate("  ").Filter!.Clauses);
    }

    [Theory]
    [InlineData("STATUS = 'Open'", "all", "STATUS", "==", "Open")]
    [InlineData("\"Size\" >= 10", "all", "Size", ">=", "10")]
    [InlineData("[AREA] < -2.5", "all", "AREA", "<", "-2.5")]
    [InlineData("NAME = 'O''Brien'", "all", "NAME", "==", "O'Brien")]
    [InlineData("NOTES IS NULL", "all", "NOTES", "is-null", "")]
    [InlineData("notes is not null", "all", "notes", "is-not-null", "")]
    [InlineData("NAME LIKE '%oak%'", "all", "NAME", "contains", "oak")]
    public void A_plain_condition_becomes_one_clause(string where, string combinator, string field, string op, string value)
    {
        var t = DefinitionQueryTranslator.Translate(where);
        Assert.True(t.Ok, t.Why);
        Assert.Equal(combinator, t.Filter!.Combinator);
        Assert.Equal(new QueryClause(field, op, value), Assert.Single(t.Filter.Clauses));
    }

    [Fact]
    public void Conditions_joined_by_one_kind_of_word_become_all_or_any_and_a_word_inside_text_is_not_a_join()
    {
        var all = DefinitionQueryTranslator.Translate("A = 1 AND B = 'x and y' and C > 3").Filter!;
        Assert.Equal("all", all.Combinator);
        Assert.Equal(3, all.Clauses.Count);
        Assert.Equal("x and y", all.Clauses[1].Value);
        var any = DefinitionQueryTranslator.Translate("A = 1 OR B = 2").Filter!;
        Assert.Equal("any", any.Combinator);
    }

    [Theory]
    [InlineData("A = 1 AND B = 2 OR C = 3")]               // mixed
    [InlineData("(A = 1 OR B = 2) AND C = 3")]             // brackets
    [InlineData("UPPER(NAME) = 'X'")]                      // function
    [InlineData("STATUS <> 'Closed'")]                     // rows without a value are read differently
    [InlineData("STATUS != 'Closed'")]
    [InlineData("NAME NOT LIKE '%x%'")]
    [InlineData("TYPE IN ('a', 'b')")]
    [InlineData("N BETWEEN 1 AND 5")]
    [InlineData("NAME LIKE 'oak%'")]                       // only "contains" is carried
    [InlineData("D > DATE '2020-01-01'")]
    [InlineData("A = 1; DROP TABLE x")]
    [InlineData("A = 'open")]                              // unclosed quote
    [InlineData("A = B")]                                  // field to field
    public void Anything_else_is_refused_with_a_reason_and_never_guessed(string where)
    {
        var t = DefinitionQueryTranslator.Translate(where);
        Assert.False(t.Ok);
        Assert.False(string.IsNullOrWhiteSpace(t.Why));
        Assert.Contains("not carried", t.Why);
    }

    private static SwitchInputs Inputs(string? query, bool read = true, QueryRowCounts? counts = null) =>
        new("Parcels", MoveState.Verified, true, SourceRecheck.Unchanged, 0, read, query, counts);

    [Fact]
    public void A_layer_whose_query_was_not_read_cannot_switch()
    {
        var plan = SwitchPlans.ForSwitch(Inputs(null, read: false));
        Assert.False(plan.Allowed);
        Assert.Contains("not read", Assert.Single(plan.Blocks));
        Assert.Empty(plan.Steps);
    }

    [Fact]
    public void A_layer_with_no_query_switches_with_no_extra_step()
    {
        var plan = SwitchPlans.ForSwitch(Inputs(""));
        Assert.True(plan.Allowed);
        Assert.DoesNotContain(plan.Steps, s => s.Kind == SwitchStepKind.ApplyDefinitionQuery);
        Assert.Null(plan.ApplyFilter);
    }

    [Fact]
    public void A_query_that_cannot_be_translated_blocks_and_says_why()
    {
        var plan = SwitchPlans.ForSwitch(Inputs("STATUS <> 'Closed'", counts: new(5, 9, 5, 9)));
        Assert.False(plan.Allowed);
        Assert.Contains("STATUS <> 'Closed'", Assert.Single(plan.Blocks));
    }

    [Fact]
    public void A_translated_query_blocks_until_the_rows_are_counted_on_both_sides()
    {
        Assert.False(SwitchPlans.ForSwitch(Inputs("STATUS = 'Open'")).Allowed);
        var off = SwitchPlans.ForSwitch(Inputs("STATUS = 'Open'", counts: new(5, 9, 6, 9)));
        Assert.False(off.Allowed);
        Assert.Contains("5 rows", off.Blocks[0]);
        Assert.Contains("6", off.Blocks[0]);
        Assert.False(SwitchPlans.ForSwitch(Inputs("STATUS = 'Open'", counts: new(5, 9, 5, 10))).Allowed);
        Assert.False(SwitchPlans.ForSwitch(Inputs("STATUS = 'Open'", counts: new(-1, -1, -1, -1))).Allowed);   // a count that was not read
    }

    [Fact]
    public void A_translated_query_with_equal_counts_adds_the_step_after_the_repoint()
    {
        var plan = SwitchPlans.ForSwitch(Inputs("STATUS = 'Open'", counts: new(5, 9, 5, 9)));
        Assert.True(plan.Allowed);
        Assert.Equal(new[] { SwitchStepKind.RecordOldConnection, SwitchStepKind.Repoint, SwitchStepKind.ApplyDefinitionQuery, SwitchStepKind.RecordSwitched, SwitchStepKind.ShowRetirementChecklist }, plan.Steps.Select(s => s.Kind));
        Assert.Equal(new QueryClause("STATUS", "==", "Open"), Assert.Single(plan.ApplyFilter!.Clauses));
    }
}
