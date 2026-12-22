// SPDX-License-Identifier: AGPL-3.0-or-later
import BackgroundTasks
import Foundation

/// Sending queued records while the app is not on screen, as far as iOS allows.
///
/// Android runs a WorkManager job that fires as soon as there is a connection. iOS has no such promise: an app asks for
/// a background processing slot and the system picks the time, from battery, charging, how often the person opens the
/// app and the network. So this is "send when iOS gives us a slot", not "send at 15 minutes". What the app does itself:
/// a pass whenever it is opened or the network returns (`AppModel.syncSoon`), a short grace period to finish a pass when
/// it goes to the background (`beginBackgroundWork`), and this request for a later slot while rows are still waiting.
/// The "how records are sent" setting still rules: manual never asks for a slot, and a number of minutes is the earliest
/// the slot may start.
enum BackgroundSend {
    /// Must match `BGTaskSchedulerPermittedIdentifiers` in Info.plist.
    static let identifier = "org.gratisgis.field.queue-drain"

    /// The shortest wait asked for, so "right away" does not mean a request every second.
    static let minimumDelay: TimeInterval = 60

    /// When the next slot may start, from the send setting. Nil when the setting is manual: nothing is asked for.
    static func earliestStart(minutes: Int, now: Date) -> Date? {
        let mode = SendPolicy.clean(minutes)
        if mode == SendPolicy.manual { return nil }
        let wait = mode == SendPolicy.immediate ? minimumDelay : max(minimumDelay, TimeInterval(mode) * 60)
        return now.addingTimeInterval(wait)
    }

    /// Registers the launch handler. Call once, before the app finishes launching (from the App's init).
    @MainActor
    static func register(model: AppModel) {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: nil) { task in
            guard let task = task as? BGProcessingTask else { task.setTaskCompleted(success: false); return }
            Task { @MainActor in await run(task, model: model) }
        }
    }

    /// Asks for a slot at the earliest time the setting allows. A request already waiting is replaced, so there is
    /// never more than one. Failure (the user turned Background App Refresh off, a Simulator) is not an error: the app
    /// simply sends when it is next opened.
    static func schedule(minutes: Int, now: Date = Date()) {
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: identifier)
        guard let start = earliestStart(minutes: minutes, now: now) else { return }
        let request = BGProcessingTaskRequest(identifier: identifier)
        request.requiresNetworkConnectivity = true
        request.requiresExternalPower = false
        request.earliestBeginDate = start
        try? BGTaskScheduler.shared.submit(request)
    }

    static func cancel() { BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: identifier) }

    /// One slot: sign-in restored if the app was launched just for this, one pass, and a new request when rows remain.
    /// The system's expiry cancels the pass; a row cut off is simply sent again next time.
    @MainActor
    private static func run(_ task: BGProcessingTask, model: AppModel) async {
        let minutes = SendPolicy.clean(UserDefaults.standard.integer(forKey: "app.settings.sendMinutes"))
        model.sendMinutes = minutes
        let work = Task { @MainActor in
            if model.isRestoring { await model.restore() }
            guard model.isSignedIn else { return }
            await model.syncOutbox(manual: false)
        }
        task.expirationHandler = { work.cancel() }
        await work.value
        // Anything still waiting asks for a later slot.
        await model.scheduleBackgroundSend()
        task.setTaskCompleted(success: !work.isCancelled)
    }
}

extension AppModel {
    /// Asks for a background slot when something is waiting to go and the setting allows sending. Called when the app
    /// goes to the background and at the end of each slot.
    func scheduleBackgroundSend() async {
        let waiting = ((try? await database.collectionIdsWithWork()) ?? []).isEmpty == false
        if waiting { BackgroundSend.schedule(minutes: sendMinutes) } else { BackgroundSend.cancel() }
    }
}
