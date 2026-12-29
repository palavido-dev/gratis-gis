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
        tokens.append(center.addObserver(forName: UIResponder.keyboardWillShowNotification, object: nil, queue: .main) { [weak self] _ in
            self?.up = true
        })
        tokens.append(center.addObserver(forName: UIResponder.keyboardWillHideNotification, object: nil, queue: .main) { [weak self] _ in
            self?.up = false
        })
    }

    deinit {
        tokens.forEach { NotificationCenter.default.removeObserver($0) }
    }
}
