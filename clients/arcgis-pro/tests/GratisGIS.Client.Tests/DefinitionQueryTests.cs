// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class DefinitionQueryTests
{
    /// <summary>A copy that renamed STATUS to status_code and kept the rest.</summary>
    private static readonly Dictionary<string, CopyQueryField> Fields = new(StringComparer.OrdinalIgnoreCase)
    {
        ["STATUS"] = new("status_code", QueryFieldKind.WholeNumber),
        ["SIZE"] = new("SIZE", QueryFieldKind.WholeNumber),
        ["AREA"] = new("AREA", QueryFieldKind.Number),
        ["NAME"] = new("NAME", QueryFieldKind.Other),
        ["LABEL"] = new("label_text", QueryFieldKind.Text),
        ["KIND"] = new("KIND", QueryFieldKind.Text),
    };

    private static QueryTranslation T(string? where) => DefinitionQueryTranslator.Translate(where, Fields);

    [Fact]
    public void No_query_is_an_empty_where()
    {
        Assert.Equal("", T(null).Where);
        Assert.Equal("", T("  ").Where);
    }

    [Theory]
    [InlineData("LABEL = 'Open'", "\"label_text\" = 'Open'")]
    [InlineData("label <> 'Open'", "\"label_text\" <> 'Open'")]
    [InlineData("LABEL != 'O''Brien'", "\"label_text\" <> 'O''Brien'")]
    [InlineData("LABEL = ''", "\"label_text\" = ''")]
    [InlineData("LABEL IN ('Open', 'Closed')", "\"label_text\" IN ('Open', 'Closed')")]
    [InlineData("label in('a','b','c')", "\"label_text\" IN ('a', 'b', 'c')")]
    [InlineData("LABEL = 'a AND b (c);'", "\"label_text\" = 'a AND b (c);'")]
    [InlineData("LABEL = 'Open' AND KIND IN ('x') AND SIZE > 3", "\"label_text\" = 'Open' AND \"KIND\" IN ('x') AND \"SIZE\" > 3")]
    [InlineData("LABEL = 'a' OR KIND = 'b'", "\"label_text\" = 'a' OR \"KIND\" = 'b'")]
    public void Text_values_are_carried_as_they_were_written(string where, string expected) => Assert.Equal(expected, T(where).Where);

    [Theory]
    [InlineData("LABEL LIKE 'O%'")]
    [InlineData("LABEL = 'Open")]
    [InlineData("LABEL NOT IN ('a')")]
    [InlineData("LABEL IN (1, 2)")]
    [InlineData("LABEL IN ('a', 1)")]
    [InlineData("LABEL IN ()")]
    [InlineData("LABEL = 3")]
    [InlineData("SIZE = 'a'")]
    [InlineData("NAME = 'a'")]
    [InlineData("LABEL IS NULL")]
    [InlineData("UPPER(LABEL) = 'A'")]
    [InlineData("(LABEL = 'a' OR KIND = 'b') AND SIZE > 1")]
    [InlineData("LABEL = 'a' AND KIND = 'b' OR SIZE > 1")]
    [InlineData("LABEL = N'a'")]
    [InlineData("LABEL = 'a' -- note")]
    [InlineData("LABEL = KIND")]
    [InlineData("LABEL = \u0001")]
    [InlineData("LABEL IN \u0002")]
    public void Other_text_queries_are_still_refused(string where)
    {
        var t = T(where);
        Assert.False(t.Ok);
        Assert.Contains("not switched", t.Why);
    }

    [Theory]
    [InlineData("STATUS = 2", "\"status_code\" = 2")]
    [InlineData("status <> 2", "\"status_code\" <> 2")]
    [InlineData("\"Size\" >= 10", "\"SIZE\" >= 10")]
    [InlineData("[SIZE] < -2", "\"SIZE\" < -2")]
    [InlineData("AREA > 2.5", "\"AREA\" > 2.5")]
    [InlineData("SIZE IS NULL", "\"SIZE\" IS NULL")]
    [InlineData("status is not null", "\"status_code\" IS NOT NULL")]
    [InlineData("SIZE > 1 AND AREA < 9.5 and STATUS IS NOT NULL", "\"SIZE\" > 1 AND \"AREA\" < 9.5 AND \"status_code\" IS NOT NULL")]
    [InlineData("SIZE > 1 OR SIZE < -1", "\"SIZE\" > 1 OR \"SIZE\" < -1")]
    public void A_plain_query_is_rewritten_with_the_copys_field_names(string where, string expected)
    {
        var t = T(where);
        Assert.True(t.Ok, t.Why);
        Assert.Equal(expected, t.Where);
    }

    [Theory]
    [InlineData("A = 1 AND B = 2 OR C = 3")]               // mixed
    [InlineData("(SIZE = 1 OR SIZE = 2) AND AREA > 3")]    // brackets
    [InlineData("UPPER(NAME) = 'X'")]                      // function
    [InlineData("NAME = 'Open'")]                          // NAME is not a text field in this copy
    [InlineData("NAME = ''")]
    [InlineData("NAME LIKE '%oak%'")]
    [InlineData("SIZE IN (1, 2)")]
    [InlineData("SIZE BETWEEN 1 AND 5")]
    [InlineData("SIZE > DATE '2020-01-01'")]
    [InlineData("SIZE = 1; DROP TABLE x")]
    [InlineData("SIZE = SIZE")]                            // field to field
    [InlineData("MISSING = 1")]                            // not in the copy
    [InlineData("NAME = 5")]                               // a number against a text field
    [InlineData("AREA = 2.5")]                             // equal on a decimal field
    [InlineData("AREA <> 2.5")]
    [InlineData("SIZE = 2.5")]                             // a decimal against a whole number field
    [InlineData("NAME IS NULL")]                           // no value tests only on number fields
    [InlineData("NAME IS NOT NULL")]
    public void Anything_else_is_refused_with_a_reason_and_never_guessed(string where)
    {
        var t = T(where);
        Assert.False(t.Ok);
        Assert.False(string.IsNullOrWhiteSpace(t.Why));
        Assert.Contains("not carried", t.Why);
    }

    [Fact]
    public void Without_the_copys_fields_nothing_is_translated()
    {
        Assert.False(DefinitionQueryTranslator.Translate("SIZE = 1", null).Ok);
        Assert.True(DefinitionQueryTranslator.Translate("", null).Ok);
    }

    private static readonly string Ids = QueryProof.Digest(new[] { "A", "B", "C" });
    private static QueryProof Proof(long sw = 3, long swo = 9, long pw = 3, long pwo = 9, string? sd = null, string? pd = null, string where = "\"SIZE\" > 1", string src = "SIZE > 1", string? ad = null, string? pad = null) =>
        new(where, sw, swo, sd ?? Ids, pw, pwo, pd ?? Ids, src, ad ?? Ids, pad ?? Ids);

    private static SwitchInputs Inputs(string? query, bool read = true, QueryProof? proof = null, bool fields = true) =>
        new("Parcels", MoveState.Verified, true, SourceRecheck.Unchanged, 0, read, query, fields ? Fields : null, proof);

    [Fact]
    public void The_digest_is_the_same_whatever_the_order_and_capitals_and_differs_for_another_set()
    {
        Assert.Equal(Ids, QueryProof.Digest(new[] { "c", "{B}", "a" }));
        Assert.NotEqual(Ids, QueryProof.Digest(new[] { "A", "B", "D" }));
        Assert.NotEqual(Ids, QueryProof.Digest(new[] { "A", "B" }));
    }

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
        Assert.Null(plan.ApplyWhere);
    }

    [Fact]
    public void A_query_that_cannot_be_carried_blocks_and_says_why()
    {
        var plan = SwitchPlans.ForSwitch(Inputs("NAME = 'Open'", proof: Proof()));
        Assert.False(plan.Allowed);
        Assert.Contains("NAME = 'Open'", Assert.Single(plan.Blocks));
        Assert.False(SwitchPlans.ForSwitch(Inputs("SIZE = 1", proof: Proof(), fields: false)).Allowed);
    }

    [Fact]
    public void A_carried_query_blocks_until_the_rows_match_by_count_and_by_id()
    {
        Assert.False(SwitchPlans.ForSwitch(Inputs("SIZE > 1")).Allowed);   // nothing compared yet
        var off = SwitchPlans.ForSwitch(Inputs("SIZE > 1", proof: Proof(pw: 4)));
        Assert.False(off.Allowed);
        Assert.Contains("3 rows", off.Blocks[0]);
        Assert.False(SwitchPlans.ForSwitch(Inputs("SIZE > 1", proof: Proof(pwo: 10))).Allowed);
        Assert.False(SwitchPlans.ForSwitch(Inputs("SIZE > 1", proof: Proof(sw: -1, pw: -1))).Allowed);
        // The same count, other rows.
        var other = SwitchPlans.ForSwitch(Inputs("SIZE > 1", proof: Proof(pd: QueryProof.Digest(new[] { "A", "B", "D" }))));
        Assert.False(other.Allowed);
        Assert.Contains("not the same rows", other.Blocks[0]);
        Assert.False(SwitchPlans.ForSwitch(Inputs("SIZE > 1", proof: Proof(sd: "", pd: ""))).Allowed);
    }

    [Fact]
    public void A_field_called_like_a_word_of_the_language_is_quoted_and_a_proof_for_another_query_is_not_accepted()
    {
        var fields = new Dictionary<string, CopyQueryField> { ["DATE"] = new("DATE", QueryFieldKind.WholeNumber), ["IN"] = new("IN", QueryFieldKind.WholeNumber) };
        Assert.Equal("\"DATE\" > 1 AND \"IN\" IS NULL", DefinitionQueryTranslator.Translate("DATE > 1 AND [IN] IS NULL", fields).Where);
        // Measured with another where than the one that would be set.
        var plan = SwitchPlans.ForSwitch(Inputs("SIZE > 1", proof: Proof(where: "\"SIZE\" > 2")));
        Assert.False(plan.Allowed);
        Assert.Contains("different definition query", Assert.Single(plan.Blocks));
        Assert.True(SwitchPlans.ForSwitch(Inputs("SIZE > 1", proof: Proof())).Allowed);
    }

    [Fact]
    public void A_carried_query_with_the_same_rows_adds_the_step_after_the_repoint_and_names_the_map_layer()
    {
        var plan = SwitchPlans.ForSwitch(Inputs("status = 2", proof: Proof(where: "\"status_code\" = 2", src: "status = 2")));
        Assert.True(plan.Allowed);
        Assert.Equal(new[] { SwitchStepKind.RecordOldConnection, SwitchStepKind.Repoint, SwitchStepKind.ApplyDefinitionQuery, SwitchStepKind.RecordSwitched, SwitchStepKind.ShowRetirementChecklist }, plan.Steps.Select(s => s.Kind));
        Assert.Equal("\"status_code\" = 2", plan.ApplyWhere);
        Assert.Contains("portal layer itself is not filtered", plan.Steps[2].Text);
    }

    [Fact]
    public void A_carried_text_condition_warns_that_the_portal_compares_text_exactly_and_a_number_query_does_not()
    {
        var text = SwitchPlans.ForSwitch(Inputs("LABEL = 'Open'", proof: Proof(where: "\"label_text\" = 'Open'", src: "LABEL = 'Open'")));
        Assert.True(text.Allowed);
        Assert.Contains(text.Warnings, w => w.Contains("compares text exactly"));
        var number = SwitchPlans.ForSwitch(Inputs("status = 2", proof: Proof(where: "\"status_code\" = 2", src: "status = 2")));
        Assert.DoesNotContain(number.Warnings, w => w.Contains("compares text exactly"));
    }

    [Fact]
    public void A_proof_made_under_another_source_query_is_not_accepted()
    {
        var plan = SwitchPlans.ForSwitch(Inputs("SIZE > 1", proof: Proof(src: "SIZE > 2")));
        Assert.False(plan.Allowed);
        Assert.Contains(plan.Blocks, b => b.Contains("not the one the rows were compared under"));
    }

    [Theory]
    [InlineData(0, 9, "no rows")]
    [InlineData(9, 9, "every row")]
    public void Rows_that_cannot_tell_a_right_rewrite_from_a_wrong_one_do_not_prove_it(long with, long without, string word)
    {
        var plan = SwitchPlans.ForSwitch(Inputs("SIZE > 1", proof: Proof(sw: with, swo: without, pw: with, pwo: without)));
        Assert.False(plan.Allowed);
        Assert.Contains(plan.Blocks, b => b.Contains(word));
    }
}
