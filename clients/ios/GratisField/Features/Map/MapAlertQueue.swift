// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Why the map explains that location is not usable (the alert's text and whether it offers Settings).
enum LocationAlert: Equatable { case settings, restricted }

/// An alert the map screen can show.
enum MapAlert: Equatable {
    case location(LocationAlert)
    /// A hands-free session could not start or stopped; `stop` is true when it had been listening.
    case voice(VoiceProblem, stop: Bool)

    /// Alerts of one kind replace each other: only the newest is worth saying.
    fileprivate var kind: Int {
        switch self {
        case .location: return 0
        case .voice: return 1
        }
    }
}

/// The one place that decides when the map screen shows an alert. SwiftUI drops an alert asked for from under a cover or a
/// sheet, in the same update that one closes, or while another alert is on screen, and the map stays touchable behind some
/// sheets. So every alert the map can show goes through here: it is added, and shown only when no form, scanner or sheet is
/// up and no other alert is on screen, half a second after the last of them has gone. Each alert is asked, just before it
/// shows, whether it is still needed. Nothing is dropped for taking long: it waits as long as it has to.
@MainActor
final class MapAlertQueue: ObservableObject {
    /// The alert on screen now; the map's alert binds to it.
    @Published private(set) var current: MapAlert?
    /// The entry behind `current`, kept so it can be put back at the front if the screen turns out not to have shown it.
    private var currentEntry: Entry?
    /// An alert that was put back because a cover or sheet went up as it was shown. If the person did answer it in that
    /// instant, the answer arrives while it waits here, and it is then dropped rather than said a second time.
    private var putBack: Entry?

    private struct Entry {
        let alert: MapAlert
        let stillNeeded: () -> Bool
        let onShow: () -> Void
    }

    private var waiting: [Entry] = []
    private var cover = false
    private var sheet = false
    /// Something has just gone (a cover, a sheet or an alert): the next alert waits for `delay` after it.
    private var settling = false
    private var generation = 0
    private let delay: TimeInterval
    private let schedule: (TimeInterval, @escaping () -> Void) -> Void

    /// `schedule` runs a block after a delay; tests pass their own, so the order can be checked without waiting.
    init(delay: TimeInterval = 0.5,
         schedule: @escaping (TimeInterval, @escaping () -> Void) -> Void = { seconds, block in
             DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { block() }
         }) {
        self.delay = delay
        self.schedule = schedule
    }

    /// True while a cover, a sheet or an alert is up.
    var busy: Bool { cover || sheet || current != nil }
    /// What is waiting, in order (for tests and logs).
    var pending: [MapAlert] { waiting.map(\.alert) }

    /// Ask for an alert. A waiting one of the same kind is replaced. It shows at once when the screen is quiet.
    func add(_ alert: MapAlert, stillNeeded: @escaping () -> Bool = { true }, onShow: @escaping () -> Void = {}) {
        waiting.removeAll { $0.alert.kind == alert.kind }
        waiting.append(Entry(alert: alert, stillNeeded: stillNeeded, onShow: onShow))
        showNext()
    }

    /// A form or the scanner is over the map (true as it is asked for, false once it has finished leaving).
    func setCover(_ up: Bool) { set(&cover, up) }

    /// Any sheet of the map is up.
    func setSheet(_ up: Bool) { set(&sheet, up) }

    /// The person answered the alert that was on screen.
    func answered() {
        guard current != nil else {
            // The alert was put back a moment ago, but the person had in fact answered it: it is not said again.
            if let gone = putBack {
                waiting.removeAll { $0.alert == gone.alert }
                putBack = nil
            }
            return
        }
        current = nil
        currentEntry = nil
        settle()
    }

    /// The map has gone: nothing is left to say on it.
    func clear() {
        waiting.removeAll()
        putBack = nil
        current = nil
        currentEntry = nil
        generation += 1
        settling = false
    }

    private func set(_ flag: inout Bool, _ up: Bool) {
        guard flag != up else { return }
        flag = up
        if up {
            // A cover or sheet came up while an alert was marked as showing: SwiftUI drops an alert presented in the same
            // instant, and it would never be asked for again. Put it back at the front; it shows after the cover has gone.
            if let entry = currentEntry {
                waiting.insert(entry, at: 0)
                putBack = entry
                current = nil
                currentEntry = nil
            }
        } else {
            settle()
        }
    }

    /// Wait `delay` after something went, then show the next alert (if the screen is still quiet).
    private func settle() {
        settling = true
        generation += 1
        let mine = generation
        schedule(delay) { [weak self] in
            guard let self, self.generation == mine else { return }
            self.settling = false
            self.showNext()
        }
    }

    private func showNext() {
        guard !cover, !sheet, !settling, current == nil else { return }
        while !waiting.isEmpty {
            let next = waiting.removeFirst()
            if next.stillNeeded() {
                current = next.alert
                currentEntry = next
                putBack = nil
                next.onShow()
                return
            }
        }
    }
}
