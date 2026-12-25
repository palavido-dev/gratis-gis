// SPDX-License-Identifier: AGPL-3.0-or-later
namespace GratisGIS.Client.Move;

/// <summary>
/// Wraps a progress handler so one that throws can never stop or fail a copy. A progress line is only a message to the person; the work it
/// reports on goes on. A handler that throws is logged once (to the trace log) and then no longer called for the rest of the run, and only a
/// cancel from the person (which comes through the cancellation token, never through a handler) stops the work.
/// <para>
/// The limit: this protects a handler that runs inside <c>Report</c>. A <c>Progress&lt;T&gt;</c> made on Pro's UI thread only posts the report to
/// that thread, so an exception in its handler is thrown later on the UI thread, outside this wrapper. Handlers that touch the screen must
/// catch their own exceptions (see the progress handler in Publishing.cs).
/// </para>
/// </summary>
internal sealed class SafeProgress<T> : IProgress<T>
{
    private readonly IProgress<T> _inner;
    private int _failed;

    private SafeProgress(IProgress<T> inner) { _inner = inner; }

    /// <summary>Null stays null, so callers keep their <c>progress?.Report</c>. A wrapped handler is not wrapped twice.</summary>
    public static IProgress<T>? Wrap(IProgress<T>? progress) => progress switch
    {
        null => null,
        SafeProgress<T> already => already,
        _ => new SafeProgress<T>(progress),
    };

    /// <summary>How many reports were dropped because the handler threw. For a test and for the trace log.</summary>
    public int Dropped => _failed;

    public void Report(T value)
    {
        if (Volatile.Read(ref _failed) > 0) { Interlocked.Increment(ref _failed); return; }   // the handler threw before: it is not called again
        try { _inner.Report(value); }
        catch (Exception e)
        {
            // The failure is logged; later reports are only counted. Nothing is rethrown, whatever the exception is.
            if (Interlocked.Increment(ref _failed) == 1)
                System.Diagnostics.Trace.TraceWarning("A progress handler threw and its reports are being ignored: " + e.GetType().Name + ": " + e.Message);
        }
    }
}
