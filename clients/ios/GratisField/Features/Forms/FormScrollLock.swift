import SwiftUI

/// Lets a question that is dragged with a finger (a hotspot point) stop the form behind it from scrolling for as long as the
/// finger is down. A SwiftUI gesture with high priority does not always beat the scroll view's own pan, most often on an iPad
/// where the form is a sheet, so the drag also switches scrolling off, which cancels a pan that has already begun.
@MainActor
final class FormScrollLock: ObservableObject {
    /// Who holds the form still: one key per finger on a point ("question path#point"). Scrolling is off while any is held.
    @Published private(set) var holds: Set<String> = []
    var locked: Bool { !holds.isEmpty }

    func hold(_ key: String) { holds.insert(key) }
    func release(_ key: String) { holds.remove(key) }
    /// Lets go of every hold a question has (its touch was cancelled, or the question left the screen).
    func releaseAll(prefix: String) {
        let kept = holds.filter { !$0.hasPrefix(prefix) }
        if kept != holds { holds = kept }
    }
    /// The backstop: a page change or the app leaving the foreground ends every touch.
    func reset() { if !holds.isEmpty { holds = [] } }
}

private struct FormScrollLockKey: EnvironmentKey {
    static let defaultValue: FormScrollLock? = nil
}

extension EnvironmentValues {
    var formScrollLock: FormScrollLock? {
        get { self[FormScrollLockKey.self] }
        set { self[FormScrollLockKey.self] = newValue }
    }
}
