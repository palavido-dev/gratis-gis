// SPDX-License-Identifier: AGPL-3.0-or-later
using GratisGIS.Client.Move;
using Xunit;

namespace GratisGIS.Client.Tests;

public class SafeProgressTests
{
    private sealed class Throwing<T> : IProgress<T>
    {
        public int Calls;
        public void Report(T value) { Calls++; throw new InvalidOperationException("the window is closed"); }
    }

    [Fact]
    public void A_handler_that_throws_is_logged_once_and_never_stops_the_work()
    {
        var inner = new Throwing<int>();
        var safe = (SafeProgress<int>)SafeProgress<int>.Wrap(inner)!;
        for (var i = 0; i < 5; i++) safe.Report(i);   // no exception reaches the caller
        Assert.Equal(1, inner.Calls);                  // the handler that threw is not called again
        Assert.Equal(5, safe.Dropped);
    }

    [Fact]
    public void Even_a_cancel_thrown_by_a_handler_does_not_cancel_the_work()
    {
        var safe = SafeProgress<int>.Wrap(new Progress2<int>(_ => throw new OperationCanceledException()))!;
        safe.Report(1);
    }

    [Fact]
    public void Null_stays_null_and_a_wrapped_handler_is_not_wrapped_twice()
    {
        Assert.Null(SafeProgress<int>.Wrap(null));
        var once = SafeProgress<int>.Wrap(new Throwing<int>())!;
        Assert.Same(once, SafeProgress<int>.Wrap(once));
    }

    private sealed class Progress2<T>(Action<T> a) : IProgress<T>
    {
        public void Report(T value) => a(value);
    }
}
