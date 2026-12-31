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
    /// How many times this ask has been presented: the form presents it once more by itself if it did not appear.
    var attempt = 1
}

/// The form's one owner of what is shown over it. Question views used to carry a `fullScreenCover` or `sheet` each, with a
/// Bool that stayed true if SwiftUI dropped the presentation, which left the button dead until the form was reopened (the
/// sketch's Draw, seen in a UI run on Dec 30). Here the form holds the open screen as an item, a question only asks, and
/// asking again always presents again. The path and area screens work the same way on the capture screen.
@MainActor
final class FormPresenter: ObservableObject {
    @Published private(set) var current: FormPresentation?
    /// The form's answers now, set by the form: what a result is checked against.
    var snapshot: () -> FormSnapshot = { FormSnapshot() }
    /// The question that asked, and the entry it was in (by stable id, not by position), when the screen opened.
    private var scope: (path: String, keys: [String: String])?
    private var appeared: UUID?
    /// How long a screen has to appear before the form presents it once more by itself.
    static let appearWait: UInt64 = 600_000_000

    /// Show a screen over the form. The keyboard of the field behind goes down first, so it never sits over the new
    /// screen's buttons. `content` gets a `close` to call when the screen is done.
    /// `path` is the asking question's answer path: the screen is closed, and its result dropped, if that question leaves
    /// the form or its repeat entry is removed while the screen is open.
    func present(fullScreen: Bool, path: String? = nil, _ content: @escaping (_ close: @escaping () -> Void) -> AnyView) {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        scope = path.map { ($0, LateClips.entryKeys(snapshot().entryIds, path: $0)) }
        let item = FormPresentation(fullScreen: fullScreen, content: content)
        current = item
        watch(item)
    }

    func close() { current = nil }

    /// The screen is on screen. Called by the screen's own onAppear.
    func didAppear(_ item: FormPresentation) { appeared = item.id }

    /// If the screen has not appeared shortly after the ask, present it once more with a new identity (UIKit can refuse a
    /// presentation that starts while another is changing).
    private func watch(_ item: FormPresentation) {
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: Self.appearWait)
            guard let self, let now = self.current, now.id == item.id, self.appeared != item.id, now.attempt < 2 else { return }
            var again = FormPresentation(fullScreen: now.fullScreen, content: now.content)
            again.attempt = now.attempt + 1
            self.current = again
            self.watch(again)
        }
    }

    /// What a slow result must remember when it is asked for, to be checked when it arrives (a gallery picture still being
    /// saved when its repeat entry is removed).
    func entryKeys(for path: String) -> [String: String] { LateClips.entryKeys(snapshot().entryIds, path: path) }

    func isStillThere(path: String, keys: [String: String]) -> Bool {
        Self.stillThere(path: path, keys: keys, in: snapshot())
    }

    /// Whether a question is still the same one it was when its screen opened: shown, and in the same repeat entries.
    static func stillThere(path: String, keys: [String: String], in snapshot: FormSnapshot) -> Bool {
        if snapshot.states[path]?.visible == false { return false }
        return LateClips.entryKeys(snapshot.entryIds, path: path) == keys
    }

    /// Called when the form's answers change: the open screen goes if its question is gone.
    func formChanged() {
        guard current != nil, let scope else { return }
        if !Self.stillThere(path: scope.path, keys: scope.keys, in: snapshot()) { current = nil }
    }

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
            item.content { presenter.close(item) }.onAppear { presenter.didAppear(item) }
        })
        .background(Color.clear.sheet(item: presenter.binding(fullScreen: false)) { item in
            item.content { presenter.close(item) }.onAppear { presenter.didAppear(item) }
        })
    }
}
