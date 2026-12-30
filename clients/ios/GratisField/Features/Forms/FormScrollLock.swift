import SwiftUI

/// Lets a question that is dragged with a finger (a hotspot point) stop the form behind it from scrolling for as long as the
/// finger is down. A SwiftUI gesture with high priority does not always beat the scroll view's own pan, most often on an iPad
/// where the form is a sheet, so the drag also switches scrolling off, which cancels a pan that has already begun.
@MainActor
final class FormScrollLock: ObservableObject {
    @Published var locked = false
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
