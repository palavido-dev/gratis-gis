// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The one mutable state of an open form. Edits show at once (the typed text and the answer are stored before
/// the engine answers), then the engine recalculates, one run at a time; a result an even newer edit has
/// already outrun is dropped, so the screen never steps back to a stale value while someone types.
@MainActor
final class FormController: ObservableObject {
    @Published private(set) var snapshot = FormSnapshot()
    @Published private(set) var ready = false
    @Published private(set) var failure: String?
    /// Why the form cannot be filled in on this build (it needs a newer engine), or nil.
    @Published private(set) var blocked: String?
    @Published private(set) var submitting = false
    /// True once the person changed anything, for the Back confirmation.
    @Published private(set) var touched = false
    @Published var pageIndex = 0

    let session: FormSession
    /// What the engine said about each question when the form opened (for `EditDiff.nullable`).
    private(set) var statesAtOpen: [String: QuestionState] = [:]
    private var generation = 0
    private var chain: Task<Void, Never>?

    init(session: FormSession) {
        self.session = session
    }

    var model: FormModel { session.model }

    /// Start from `initial` (a restored draft, an existing record's answers, or empty).
    func open(_ initial: JSONObject, requiredEngineVersion: Int? = nil) async {
        if let message = await session.engineGate(requiredVersion: requiredEngineVersion) {
            blocked = message
            return
        }
        do {
            snapshot = try await session.open(initial)
            statesAtOpen = snapshot.states
            ready = true
        } catch {
            failure = "\(error)"
        }
    }

    /// Store one answer (nil clears it). `raw` is the text as typed, when there is one.
    func answer(_ path: String, _ value: JSONValue?, raw: String? = nil) {
        touched = true
        snapshot.response = ResponsePath.set(snapshot.response, path, value)
        if let raw { snapshot.raw[path] = raw } else { snapshot.raw.removeValue(forKey: path) }
        recalculate()
    }

    func addEntry(_ groupPath: String) {
        touched = true
        snapshot.response = ResponsePath.addEntry(snapshot.response, groupPath)
        recalculate()
    }

    func removeEntry(_ groupPath: String, index: Int) {
        touched = true
        snapshot.response = ResponsePath.removeEntry(snapshot.response, groupPath, index)
        snapshot.raw = snapshot.raw.filter { !$0.key.hasPrefix("\(groupPath)[") }
        recalculate()
    }

    private func recalculate() {
        generation += 1
        let mine = generation
        let previous = chain
        chain = Task { [weak self] in
            await previous?.value
            guard let self else { return }
            let current = self.snapshot
            do {
                let next = try await self.session.refresh(current)
                // Newer edits are already queued: their run will show the settled result.
                if self.generation == mine { self.snapshot = next }
            } catch {
                if self.generation == mine { self.failure = "\(error)" }
            }
        }
    }

    /// Validate and, when the form is valid, hand back what to save. An invalid form keeps the messages and
    /// moves to the first page that has one.
    func submit() async -> SubmitOutcome? {
        submitting = true
        defer { submitting = false }
        await chain?.value
        do {
            let outcome = try await session.submit(snapshot)
            switch outcome {
            case .invalid(let snap):
                snapshot = snap
                goToFirstPageWithAMessage()
            case .valid(let snap, _, _):
                snapshot = snap
            }
            return outcome
        } catch {
            failure = "\(error)"
            return nil
        }
    }

    private func goToFirstPageWithAMessage() {
        let pages = model.pages
        for (i, page) in pages.enumerated() where page.questions.contains(where: { hasMessage($0, prefix: "") }) {
            pageIndex = i
            return
        }
    }

    private func hasMessage(_ q: FormQuestion, prefix: String) -> Bool {
        let path = prefix + q.id
        if snapshot.errors[path] != nil { return true }
        if q.kind == .repeatGroup {
            let count = ResponsePath.entryCount(snapshot.response, path)
            for i in 0..<count where q.children.contains(where: { hasMessage($0, prefix: ResponsePath.entryPrefix(groupPath: path, index: i)) }) {
                return true
            }
            return false
        }
        return q.children.contains { hasMessage($0, prefix: prefix) }
    }

    func clearFailure() { failure = nil }
}
