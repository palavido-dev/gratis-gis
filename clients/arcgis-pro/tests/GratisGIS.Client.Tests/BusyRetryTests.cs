// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client;
using GratisGIS.Client.Publish;
using Xunit;

namespace GratisGIS.Client.Tests;

public class BusyRetryTests
{
    private static Task NoDelay(TimeSpan t, CancellationToken ct) => Task.CompletedTask;

    [Fact]
    public async Task A_busy_answer_is_asked_again_until_the_portal_has_room()
    {
        var calls = 0;
        var said = new List<string>();
        var r = await BusyRetry.RunAsync(() =>
        {
            calls++;
            return calls < 3 ? throw new PortalException("busy", 429) : Task.FromResult("ok");
        }, said.Add, new[] { TimeSpan.FromSeconds(1), TimeSpan.FromSeconds(1), TimeSpan.FromSeconds(1) }, NoDelay, default);
        Assert.Equal("ok", r);
        Assert.Equal(3, calls);
        Assert.Equal(2, said.Count);
        Assert.StartsWith("Waiting for another import", said[0]);
        Assert.StartsWith("Still waiting", said[1]);
    }

    [Fact]
    public async Task It_gives_up_after_the_waits_and_says_how_long_it_waited()
    {
        var calls = 0;
        var e = await Assert.ThrowsAsync<PortalException>(() => BusyRetry.RunAsync<string>(() => { calls++; throw new PortalException("busy", 429); },
            null, new[] { TimeSpan.FromSeconds(5), TimeSpan.FromSeconds(10) }, NoDelay, default));
        Assert.Equal(3, calls);
        Assert.Equal(429, e.StatusCode);
        Assert.Contains("15 seconds", e.Message);
    }

    [Theory]
    [InlineData(500, false)]
    [InlineData(403, false)]
    [InlineData(429, true)]
    public async Task Only_a_busy_answer_that_is_not_a_timeout_is_retried(int status, bool timedOut)
    {
        var calls = 0;
        await Assert.ThrowsAsync<PortalException>(() => BusyRetry.RunAsync<string>(() => { calls++; throw new PortalException("x", status) { TimedOut = timedOut }; },
            null, new[] { TimeSpan.FromSeconds(1) }, NoDelay, default));
        Assert.Equal(timedOut || status != 429 ? 1 : 2, calls);
    }
}
