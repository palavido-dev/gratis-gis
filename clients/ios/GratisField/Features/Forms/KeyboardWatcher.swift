// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI
import UIKit

/// Whether the on-screen keyboard is up. A form uses it to fold away what only informs (where the record is, the
/// voice row, Save draft) so the question being typed into keeps the room, as on Android.
final class KeyboardWatcher: ObservableObject {
    @Published private(set) var up = false
    private var tokens: [NSObjectProtocol] = []

    init() {
        let center = NotificationCenter.default
        // Counted as up only when it covers a real part of the screen: an iPad's shortcut bar, shown with a hardware
        // keyboard, is a strip of about 55 pt and must not fold the form.
        tokens.append(center.addObserver(forName: UIResponder.keyboardWillChangeFrameNotification, object: nil, queue: .main) { [weak self] note in
            guard let end = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue else { return }
            self?.up = end.height > 100 && end.minY < UIScreen.main.bounds.height
        })
        tokens.append(center.addObserver(forName: UIResponder.keyboardWillHideNotification, object: nil, queue: .main) { [weak self] _ in
            self?.up = false
        })
    }

    deinit {
        tokens.forEach { NotificationCenter.default.removeObserver($0) }
    }
}

extension View {
    /// Takes the keyboard down the moment [flag] turns true: a screen opened over a form (scanner, recorder, camera,
    /// a map) must not have the keyboard of the field behind it sitting over its buttons.
    func resignKeyboard(whenTrue flag: Bool) -> some View {
        onChange(of: flag) { now in
            if now { UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil) }
        }
    }
}
