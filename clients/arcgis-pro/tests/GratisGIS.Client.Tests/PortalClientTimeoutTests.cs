// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client;
using Xunit;

namespace GratisGIS.Client.Tests;

public class PortalClientTimeoutTests
{
    private sealed class SlowHandler(Func<CancellationToken, Task> act) : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            await act(ct);
            return new HttpResponseMessage(System.Net.HttpStatusCode.OK);
        }
    }

    private static Task Get(HttpMessageHandler h, CancellationToken ct) =>
        new PortalClient(new HttpClient(h), "https://portal.test", T.Info, new ApiKeyCredential("k")).JsonAsync(HttpMethod.Get, "items", ct: ct);

    [Fact]
    public async Task The_clients_own_timeout_is_a_portal_error_marked_timed_out()
    {
        // HttpClient's timeout surfaces as a TaskCanceledException while the caller's own token is not cancelled.
        var handler = new SlowHandler(_ => throw new TaskCanceledException("timeout", new TimeoutException()));
        var ex = await Assert.ThrowsAsync<PortalException>(() => Get(handler, CancellationToken.None));
        Assert.True(ex.TimedOut);
    }

    [Fact]
    public async Task A_cancel_by_the_person_stays_a_cancel_and_is_not_called_a_timeout()
    {
        using var cts = new CancellationTokenSource();
        cts.Cancel();
        var handler = new SlowHandler(ct => { ct.ThrowIfCancellationRequested(); return Task.CompletedTask; });
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => Get(handler, cts.Token));
    }
}
