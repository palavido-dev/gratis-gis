// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI
import UIKit

/// One screen a question asks the form to put over it: a full screen cover (the drawing screen, the camera, the barcode
/// scanner) or a sheet (the recorders, the signature pad, the gallery). Every ask is a new item with its own id, so a
/// second tap is a new presentation even if SwiftUI dropped the first one.
struct FormPresentation: Identifiable {
    let id = UUID()
    let fullScreen: Bool
    let content: (_ close: @escaping () -> Void) -> AnyView
}

/// The form's one owner of what is shown over it. Question views used to carry a `fullScreenCover` or `sheet` each, with a
/// Bool that stayed true if SwiftUI dropped the presentation, which left the button dead until the form was reopened (the
/// sketch's Draw, seen in a UI run on Dec 30). Here the form holds the open screen as an item, a question only asks, and
/// asking again always presents again. The path and area screens work the same way on the capture screen.
@MainActor
final class FormPresenter: ObservableObject {
    @Published private(set) var current: FormPresentation?

    /// Show a screen over the form. The keyboard of the field behind goes down first, so it never sits over the new
    /// screen's buttons. `content` gets a `close` to call when the screen is done.
    func present(fullScreen: Bool, _ content: @escaping (_ close: @escaping () -> Void) -> AnyView) {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        current = FormPresentation(fullScreen: fullScreen, content: content)
    }

    func close() { current = nil }

    /// Closes only what is still `item`: a late close from a screen that has already been replaced must not close its successor.
    func close(_ item: FormPresentation) {
        if current?.id == item.id { current = nil }
    }

    /// The `item` bindings of the form's cover and sheet: each shows only its own kind, and a dismissal by the person
    /// (a swipe down on a sheet) clears the item.
    func binding(fullScreen: Bool) -> Binding<FormPresentation?> {
        Binding(
            get: { [weak self] in
                guard let item = self?.current, item.fullScreen == fullScreen else { return nil }
                return item
            },
            set: { [weak self] value in
                guard value == nil, let self, let item = self.current, item.fullScreen == fullScreen else { return }
                self.current = nil
            })
    }
}

private struct FormPresenterKey: EnvironmentKey {
    static let defaultValue: FormPresenter? = nil
}

extension EnvironmentValues {
    /// The open form's presenter; nil outside a form, where nothing can be shown over a question.
    var formPresenter: FormPresenter? {
        get { self[FormPresenterKey.self] }
        set { self[FormPresenterKey.self] = newValue }
    }
}

extension View {
    /// Shows what the presenter holds: a full screen cover and a sheet, each on a view of its own (several presentation
    /// modifiers on one view are a known way for one of them to be dropped).
    func formPresentations(_ presenter: FormPresenter) -> some View {
        background(Color.clear.fullScreenCover(item: presenter.binding(fullScreen: true)) { item in
            item.content { presenter.close(item) }
        })
        .background(Color.clear.sheet(item: presenter.binding(fullScreen: false)) { item in
            item.content { presenter.close(item) }
        })
    }
}
