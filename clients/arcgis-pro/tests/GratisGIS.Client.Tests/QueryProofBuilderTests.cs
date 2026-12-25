// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class QueryProofBuilderTests
{
    private static string Id(int n) => $"61000000-0000-4000-8000-{n:x12}";

    private sealed class Side(IEnumerable<string> shown, long all) : IQueryRowSide
    {
        public List<IReadOnlyCollection<string>> Reads = new() { shown.ToList() };
        public long All = all;
        public int Calls;
        public Exception? Throws;
        public IReadOnlyCollection<string>? EveryId;
        public Task<IReadOnlyCollection<string>> IdsAllAsync(CancellationToken ct)
        {
            if (EveryId is not null) return Task.FromResult(EveryId);
            var l = Reads[0].ToList();
            for (var n = 0; l.Count < All; n++) l.Add(Id(1000 + n));
            return Task.FromResult<IReadOnlyCollection<string>>(l);
        }
        public string? LastWhere;
        public long? Shown;
        public Task<long> CountShownAsync(string where, CancellationToken ct) => Task.FromResult(Shown ?? Reads[Math.Min(Math.Max(Calls - 1, 0), Reads.Count - 1)].Count);
        public Task<IReadOnlyCollection<string>> IdsShownAsync(string where, CancellationToken ct)
        {
            LastWhere = where;
            if (Throws is not null) return Task.FromException<IReadOnlyCollection<string>>(Throws);
            return Task.FromResult(Reads[Math.Min(Calls++, Reads.Count - 1)]);
        }
        public Task<long> CountAllAsync(CancellationToken ct) => Task.FromResult(All);
    }

    private const string Where = "\"SIZE\" > 1";

    [Fact]
    public async Task The_same_rows_on_both_sides_make_an_equal_proof_whatever_their_order_or_capitals()
    {
        var src = new Side(new[] { Id(1), Id(2), Id(3) }, 9);
        var por = new Side(new[] { Id(3).ToUpperInvariant(), "{" + Id(1) + "}", Id(2) }, 9);
        var proof = await QueryProofBuilder.BuildAsync("SIZE > 1", Where, src, por, default);
        Assert.True(proof.Equal);
        Assert.Equal(Where, proof.Where);
        Assert.Equal(3, proof.SourceWith);
        Assert.Equal(9, proof.PortalWithout);
    }

    [Fact]
    public async Task The_same_number_of_other_rows_is_not_equal()
    {
        var proof = await QueryProofBuilder.BuildAsync("SIZE > 1", Where, new Side(new[] { Id(1), Id(2) }, 9), new Side(new[] { Id(1), Id(3) }, 9), default);
        Assert.False(proof.Equal);
        Assert.Equal(proof.SourceWith, proof.PortalWith);
    }

    [Fact]
    public async Task A_different_count_without_the_query_is_not_equal()
    {
        var proof = await QueryProofBuilder.BuildAsync("SIZE > 1", Where, new Side(new[] { Id(1) }, 9), new Side(new[] { Id(1) }, 10), default);
        Assert.False(proof.Equal);
    }

    [Fact]
    public async Task Rows_that_change_between_the_two_reads_are_not_a_proof()
    {
        var src = new Side(new[] { Id(1), Id(2) }, 9);
        var por = new Side(new[] { Id(1), Id(2) }, 9);
        por.Reads.Add(new[] { Id(1), Id(2), Id(4) });   // a row appeared on the portal while comparing
        var proof = await QueryProofBuilder.BuildAsync("SIZE > 1", Where, src, por, default);
        Assert.False(proof.Equal);
    }

    [Theory]
    [InlineData("")]
    [InlineData("not-an-id")]
    public async Task A_blank_or_bad_id_is_never_proven(string bad)
    {
        var proof = await QueryProofBuilder.BuildAsync("SIZE > 1", Where, new Side(new[] { Id(1), bad }, 9), new Side(new[] { Id(1), bad }, 9), default);
        Assert.False(proof.Equal);
    }

    [Fact]
    public async Task The_same_id_twice_on_a_side_is_never_proven()
    {
        var proof = await QueryProofBuilder.BuildAsync("SIZE > 1", Where, new Side(new[] { Id(1), Id(1) }, 9), new Side(new[] { Id(1), Id(1) }, 9), default);
        Assert.False(proof.Equal);
    }

    [Fact]
    public async Task More_rows_shown_than_the_side_holds_is_never_proven()
    {
        var proof = await QueryProofBuilder.BuildAsync("SIZE > 1", Where, new Side(new[] { Id(1), Id(2) }, 1), new Side(new[] { Id(1), Id(2) }, 1), default);
        Assert.False(proof.Equal);
    }

    [Fact]
    public async Task No_rows_or_every_row_on_both_sides_is_equal_but_cannot_prove_the_rewrite()
    {
        var none = await QueryProofBuilder.BuildAsync("SIZE > 1", Where, new Side(Array.Empty<string>(), 9), new Side(Array.Empty<string>(), 9), default);
        Assert.True(none.Equal);
        Assert.False(none.Informative);
        Assert.False(none.Proven);
        var every = await QueryProofBuilder.BuildAsync("SIZE > 1", Where, new Side(new[] { Id(1), Id(2) }, 2), new Side(new[] { Id(1), Id(2) }, 2), default);
        Assert.False(every.Proven);
        Assert.False((await QueryProofBuilder.BuildAsync("SIZE > 1", Where, new Side(Array.Empty<string>(), -1), new Side(Array.Empty<string>(), -1), default)).Equal);
    }

    [Fact]
    public async Task Each_side_is_read_with_its_own_where_and_the_proof_records_both()
    {
        var src = new Side(new[] { Id(1) }, 9);
        var por = new Side(new[] { Id(1) }, 9);
        var proof = await QueryProofBuilder.BuildAsync("SIZE > 1", Where, src, por, default);
        Assert.Equal("SIZE > 1", src.LastWhere);
        Assert.Equal(Where, por.LastWhere);
        Assert.Equal("SIZE > 1", proof.SourceWhere);
        Assert.Equal(Where, proof.Where);
        Assert.True(proof.Proven);
    }

    [Fact]
    public async Task A_cut_answer_whose_count_is_larger_than_its_ids_is_never_proven()
    {
        var por = new Side(new[] { Id(1), Id(2) }, 9) { Shown = 3 };   // the portal says 3 rows match, only 2 ids came back
        var proof = await QueryProofBuilder.BuildAsync("SIZE > 1", Where, new Side(new[] { Id(1), Id(2) }, 9), por, default);
        Assert.False(proof.Equal);
    }

    [Fact]
    public async Task A_read_that_fails_or_is_cancelled_reaches_the_caller_and_is_never_a_match()
    {
        var bad = new Side(new[] { Id(1) }, 9) { Throws = new InvalidOperationException("connection lost") };
        await Assert.ThrowsAsync<InvalidOperationException>(() => QueryProofBuilder.BuildAsync("SIZE > 1", Where, bad, new Side(new[] { Id(1) }, 9), default));
        using var cts = new CancellationTokenSource();
        cts.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => QueryProofBuilder.BuildAsync("SIZE > 1", Where, new Side(new[] { Id(1) }, 9), new Side(new[] { Id(1) }, 9), cts.Token));
    }

    [Fact]
    public async Task A_proof_that_is_equal_lets_the_plan_carry_the_query()
    {
        var fields = new Dictionary<string, CopyQueryField> { ["SIZE"] = new("SIZE", QueryFieldKind.WholeNumber) };
        var proof = await QueryProofBuilder.BuildAsync("SIZE > 1", Where, new Side(new[] { Id(1), Id(2) }, 9), new Side(new[] { Id(2), Id(1) }, 9), default);
        var plan = SwitchPlans.ForSwitch(new("Parcels", MoveState.Verified, true, SourceRecheck.Unchanged, 0, true, "SIZE > 1", fields, proof));
        Assert.True(plan.Allowed, string.Join(" ", plan.Blocks));
        Assert.Equal(Where, plan.ApplyWhere);
    }

    [Fact]
    public async Task A_total_that_counts_rows_the_other_side_does_not_have_is_not_equal_even_when_the_numbers_agree()
    {
        // Same counts everywhere, but the portal total holds a row the reader of SDE does not: an unverified total must not pass.
        var src = new Side(new[] { Id(1), Id(2) }, 9);
        var por = new Side(new[] { Id(1), Id(2) }, 9);
        var other = Enumerable.Range(1, 7).Select(n => Id(2000 + n)).Concat(new[] { Id(1), Id(2) }).ToList();
        por.EveryId = other;
        Assert.False((await QueryProofBuilder.BuildAsync("SIZE > 1", Where, src, por, default)).Equal);
    }

    [Fact]
    public async Task All_ids_must_match_the_total_and_contain_the_shown_rows()
    {
        var short1 = new Side(new[] { Id(1), Id(2) }, 9) { EveryId = new[] { Id(1), Id(2), Id(3) } };   // total says 9, only 3 ids came back
        Assert.False((await QueryProofBuilder.BuildAsync("SIZE > 1", Where, short1, new Side(new[] { Id(1), Id(2) }, 9), default)).Equal);
        var lost = new Side(new[] { Id(1), Id(2) }, 3) { EveryId = new[] { Id(5), Id(6), Id(7) } };    // a shown row is not among all the rows
        Assert.False((await QueryProofBuilder.BuildAsync("SIZE > 1", Where, lost, new Side(new[] { Id(1), Id(2) }, 3), default)).Equal);
    }
}
