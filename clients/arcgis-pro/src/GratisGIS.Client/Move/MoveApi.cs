// SPDX-License-Identifier: AGPL-3.0-or-later
using System.Text.Json;

namespace GratisGIS.Client.Move;

/// <summary>One recorded step of a move, as the portal keeps it.</summary>
/// <param name="From">The state before this step, null for the layer's first step.</param>
/// <param name="CopyJobId">The copy job the layer's copy point named at this step (copied, verified and switched steps).</param>
public sealed record MoveHistoryStep(MoveState State, string? At, string? ByName, string? Note, MoveState? From = null, string? CopyJobId = null);

/// <summary>Where a layer stands in a move. <see cref="State"/> is null for a layer nobody has moved.</summary>
public sealed record MoveStateAnswer(MoveState? State, string? RunId, bool Incomplete, IReadOnlyList<MoveState> Next, IReadOnlyList<MoveHistoryStep> History)
{
    public static MoveStateAnswer FromJson(JsonElement e)
    {
        MoveState? state = null;
        string? run = null;
        var history = new List<MoveHistoryStep>();
        if (e.TryGetProperty("moveState", out var m) && m.ValueKind == JsonValueKind.Object)
        {
            state = MoveStates.Parse(Str(m, "state"));
            run = Str(m, "runId");
            if (m.TryGetProperty("history", out var h) && h.ValueKind == JsonValueKind.Array)
                foreach (var s in h.EnumerateArray())
                    if (MoveStates.Parse(Str(s, "state")) is { } st)
                    {
                        string? job = null;
                        if (s.TryGetProperty("evidence", out var ev) && ev.ValueKind == JsonValueKind.Object) job = Str(ev, "copyJobId");
                        history.Add(new MoveHistoryStep(st, Str(s, "at"), Str(s, "byName"), Str(s, "note"), Str(s, "from") is null or "none" ? null : MoveStates.Parse(Str(s, "from")), job));
                    }
        }
        var next = new List<MoveState>();
        if (e.TryGetProperty("next", out var n) && n.ValueKind == JsonValueKind.Array)
            foreach (var x in n.EnumerateArray())
                if (MoveStates.Parse(x.GetString()) is { } ns) next.Add(ns);
        var incomplete = e.TryGetProperty("incomplete", out var i) && i.ValueKind == JsonValueKind.True;
        return new MoveStateAnswer(state, run, incomplete, next, history);
    }

    private static string? Str(JsonElement e, string name) => e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
}

/// <summary>What the portal recorded when the last copy committed. The edit guard compares the layer with this.</summary>
public sealed record CopyPoint(long SyncVersion, string? CopiedAt, long AttachmentEdits, string? CopyJobId);

/// <summary>The server-owned facts about one layer that a move cares about, read from the item.</summary>
public sealed record LayerMoveFacts(CopyPoint? CopyPoint, bool RepeatAllowed, string? RepeatReason, MoveState? State, string? RunId);

/// <summary>The portal refused a step because the layer is not where the add-in thought it was (HTTP 409). The text is the portal's own, in plain words.</summary>
public sealed class MoveConflictException : Exception
{
    public MoveConflictException(string message, Exception? inner = null) : base(message, inner) { }
}

/// <summary>The portal does not know a field the add-in sent (it answered 400 "should not exist"), so it is older than the move feature.</summary>
public sealed class PortalTooOldException : Exception
{
    public const string Text = "This portal is too old for moving layers.";
    public PortalTooOldException(Exception? inner = null) : base(Text, inner) { }

    /// <summary>True for the answer an older portal gives to a field it does not know.</summary>
    public static bool IsUnknownField(PortalException ex) =>
        ex.StatusCode == 400 && ex.Message.Contains("should not exist", StringComparison.OrdinalIgnoreCase);
}

/// <summary>Someone else's copy run is on the layer. The text says who began it and when, when the portal knows.</summary>
public sealed class MoveForeignRunException : Exception
{
    public string? ByName { get; }
    public string? At { get; }
    public MoveForeignRunException(string? byName, string? at) : base(MessageFor(byName, at)) { ByName = byName; At = at; }
    private static string MessageFor(string? by, string? at) =>
        "Another copy run is on this layer" + (by is { Length: > 0 } ? $", started by {by}" : "") + (at is { Length: > 0 } ? $" at {at}" : "") + ". Nothing was changed. Ask them, or look at the layer in the portal.";
}

/// <summary>What was compared when a copy is marked verified.</summary>
public sealed record MoveSummary(long RowsCompared, long RowsDiffering, string HashSpec);

/// <summary>
/// The portal's move calls for one layer: read the state, take a step, release an abandoned copy, and read the
/// copy point. Every step names the state the add-in last saw, so a second computer or a second person cannot
/// quietly step over it: that is a <see cref="MoveConflictException"/>.
/// </summary>
public sealed class MoveApi
{
    private readonly PortalClient _c;
    public MoveApi(PortalClient client) => _c = client;

    private static string Base(string itemId, string layerId) =>
        $"/items/{Uri.EscapeDataString(itemId)}/layers/{Uri.EscapeDataString(layerId)}/move-state";

    public async Task<MoveStateAnswer> GetAsync(string itemId, string layerId, CancellationToken ct = default) =>
        MoveStateAnswer.FromJson(await _c.JsonAsync(HttpMethod.Get, Base(itemId, layerId), null, null, ct).ConfigureAwait(false));

    /// <param name="from">The state the add-in last saw; null for a layer with no move yet.</param>
    /// <param name="runId">The id the copying step answered with. Every later step of the run sends it.</param>
    public async Task<MoveStateAnswer> StepAsync(string itemId, string layerId, MoveState to, MoveState? from, string? runId = null,
        bool takeOver = false, string? note = null, MoveSummary? summary = null, CancellationToken ct = default,
        string? nextRunId = null, string? sourcePoint = null)
    {
        if (to == MoveState.Copying && string.IsNullOrWhiteSpace(runId))
            throw new ArgumentException("A copying step needs a run id. Use StartRunAsync to begin a run.", nameof(runId));
        var body = new Dictionary<string, object?>
        {
            ["state"] = MoveStates.Wire(to),
            ["from"] = from is { } f ? MoveStates.Wire(f) : "none",
        };
        if (!string.IsNullOrEmpty(runId)) body["runId"] = runId;
        if (takeOver) body["takeOver"] = true;
        if (!string.IsNullOrEmpty(nextRunId)) body["nextRunId"] = nextRunId;
        if (!string.IsNullOrWhiteSpace(sourcePoint)) body["sourcePoint"] = sourcePoint!.Length > 200 ? sourcePoint[..200] : sourcePoint;
        if (!string.IsNullOrWhiteSpace(note)) body["note"] = note!.Length > 500 ? note[..500] : note;
        if (summary is not null) body["summary"] = new { rowsCompared = summary.RowsCompared, rowsDiffering = summary.RowsDiffering, hashSpec = summary.HashSpec };
        try
        {
            return MoveStateAnswer.FromJson(await _c.JsonAsync(HttpMethod.Post, Base(itemId, layerId), body, null, ct).ConfigureAwait(false));
        }
        catch (PortalException ex) when (ex.StatusCode == 409 || IsTransient(ex))
        {
            // The answer may have been lost after the portal took the step. If the layer is already at the target
            // state in this run, the step is done; anything else is a real conflict or a real failure.
            if (await AlreadyAtAsync(itemId, layerId, to, string.IsNullOrEmpty(nextRunId) ? runId : nextRunId, ct).ConfigureAwait(false) is { } done) return done;
            if (ex.StatusCode == 409) throw new MoveConflictException(PlainText(ex.Message), ex);
            throw;
        }
    }

    private async Task<MoveStateAnswer?> AlreadyAtAsync(string itemId, string layerId, MoveState to, string? runId, CancellationToken ct)
    {
        try
        {
            var now = await GetAsync(itemId, layerId, ct).ConfigureAwait(false);
            if (now.State == to && (string.IsNullOrEmpty(runId) || now.RunId == runId)) return now;
        }
        catch (PortalException) { /* cannot tell: report the original failure */ }
        return null;
    }

    private static bool IsTransient(PortalException ex) => ex.StatusCode is null or 408 or 429 or >= 500;

    /// <summary>
    /// Begin a copy run with an id of the add-in's own. The portal keeps the proposed id, so an answer that carries a
    /// different one means someone else's run is on the layer: that is a <see cref="MoveForeignRunException"/> and the add-in goes no further.
    /// </summary>
    /// <param name="proposedRunId">The run id to begin with. The caller saves it before this request, so a lost answer can be reconciled.</param>
    /// <param name="currentRunId">For a repeat from copied or verified: the run the layer is in. The portal then takes <paramref name="proposedRunId"/> as the new run.</param>
    public async Task<(MoveStateAnswer Answer, string RunId)> StartRunAsync(string itemId, string layerId, MoveState? from, string? note = null, CancellationToken ct = default,
        string? currentRunId = null, string? proposedRunId = null)
    {
        var repeat = !string.IsNullOrEmpty(currentRunId);
        var runId = string.IsNullOrEmpty(proposedRunId) ? Guid.NewGuid().ToString() : proposedRunId!;
        MoveStateAnswer a;
        try
        {
            a = repeat
                ? await StepAsync(itemId, layerId, MoveState.Copying, from, currentRunId, false, note, null, ct, nextRunId: runId).ConfigureAwait(false)
                : await StepAsync(itemId, layerId, MoveState.Copying, from, runId, false, note, null, ct).ConfigureAwait(false);
        }
        catch (PortalException ex) when (PortalTooOldException.IsUnknownField(ex)) { throw new PortalTooOldException(ex); }
        if (a.RunId != runId)
        {
            var who = a.History.LastOrDefault(h => h.State == MoveState.Copying);
            throw new MoveForeignRunException(who?.ByName, who?.At);
        }
        return (a, runId);
    }

    /// <summary>Let go of an abandoned copy on purpose, after the person confirmed that it may be missing rows.</summary>
    public async Task<MoveStateAnswer> ReleaseAsync(string itemId, string layerId, CancellationToken ct = default)
    {
        try
        {
            return MoveStateAnswer.FromJson(await _c.JsonAsync(HttpMethod.Post, Base(itemId, layerId) + "/release", new { confirm = true }, null, ct).ConfigureAwait(false));
        }
        catch (PortalException ex) when (ex.StatusCode == 409 || IsTransient(ex))
        {
            // A release that already happened leaves no move state at all.
            try
            {
                var now = await GetAsync(itemId, layerId, ct).ConfigureAwait(false);
                if (now.State is null) return now;
            }
            catch (PortalException) { /* cannot tell */ }
            if (ex.StatusCode == 409) throw new MoveConflictException(PlainText(ex.Message), ex);
            throw;
        }
    }

    /// <summary>The layer's copy point, move state and repeat flag, read from the item the way the portal stores them.</summary>
    public async Task<LayerMoveFacts?> FactsAsync(string itemId, string layerId, CancellationToken ct = default)
    {
        var item = await _c.JsonAsync(HttpMethod.Get, $"/items/{Uri.EscapeDataString(itemId)}", null, null, ct).ConfigureAwait(false);
        if (!item.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Object) return null;
        if (!data.TryGetProperty("layers", out var layers) || layers.ValueKind != JsonValueKind.Array) return null;
        foreach (var l in layers.EnumerateArray())
        {
            if (!l.TryGetProperty("id", out var id) || id.GetString() != layerId) continue;
            CopyPoint? cp = null;
            if (l.TryGetProperty("copyPoint", out var c) && c.ValueKind == JsonValueKind.Object && c.TryGetProperty("syncVersion", out var sv) && sv.TryGetInt64(out var syncVersion))
                cp = new CopyPoint(syncVersion, Str(c, "copiedAt"), c.TryGetProperty("attachmentEdits", out var ae) && ae.TryGetInt64(out var aev) ? aev : 0, Str(c, "copyJobId"));
            var allowed = false;
            string? reason = null;
            if (l.TryGetProperty("moveRepeat", out var r) && r.ValueKind == JsonValueKind.Object)
            {
                allowed = r.TryGetProperty("allowed", out var a) && a.ValueKind == JsonValueKind.True;
                reason = Str(r, "reason");
            }
            MoveState? state = null;
            string? run = null;
            if (l.TryGetProperty("moveState", out var ms) && ms.ValueKind == JsonValueKind.Object)
            {
                state = MoveStates.Parse(Str(ms, "state"));
                run = Str(ms, "runId");
            }
            return new LayerMoveFacts(cp, allowed, reason, state, run);
        }
        return null;
    }

    /// <summary>The portal's message without the "The portal answered HTTP 409." prefix the client adds.</summary>
    private static string PlainText(string message)
    {
        const string prefix = "The portal answered HTTP 409.";
        return message.StartsWith(prefix, StringComparison.Ordinal) ? message[prefix.Length..].Trim() : message;
    }

    private static string? Str(JsonElement e, string name) => e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
}
