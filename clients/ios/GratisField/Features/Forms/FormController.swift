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
    /// The current page as its place among all the form's pages, hidden ones included, so a page that hides or
    /// shows ahead of it does not move the person to another page.
    @Published var pageKey = 0

    let session: FormSession
    /// What the engine said about each question when the form opened (for `EditDiff.nullable`).
    private(set) var statesAtOpen: [String: QuestionState] = [:]
    /// The file questions the person took a stored file off, so a save knows a shorter list is a removal and not an answer
    /// that went missing.
    private(set) var removedStored: Set<String> = []
    private var generation = 0
    private var chain: Task<Void, Never>?
    /// A new record's calculation rules, shown as the person picks. Set once its pick lists are on hand.
    private var liveFill: LiveFill?

    /// Starts showing calculated values. A pick made while the lists were loading fills now.
    func setLiveFill(_ live: LiveFill?) {
        liveFill = live
        if live != nil, ready { recalculate() }
    }

    init(session: FormSession) {
        self.session = session
    }

    var model: FormModel { session.model }

    /// Lists arrived after the form opened and the session took their choices: show them and let the engine run again.
    func choicesChanged() {
        objectWillChange.send()
        recalculate()
    }

    /// Start from `initial` (a restored draft, an existing record's answers, or empty).
    func open(_ initial: JSONObject, entryIds: [String: [String]] = [:], lineage: String? = nil, requiredEngineVersion: Int? = nil) async {
        if let message = await session.engineGate(requiredVersion: requiredEngineVersion) {
            blocked = message
            return
        }
        do {
            snapshot = try await session.open(initial, entryIds: entryIds, lineage: lineage)
            statesAtOpen = snapshot.states
            ready = true
        } catch {
            failure = "\(error)"
        }
    }

    /// The answers were kept from an earlier, unsaved edit: they count as changed, so they are kept again as they change.
    func markTouched() { touched = true }

    /// Store one answer (nil clears it). `raw` is the text as typed, when there is one.
    func answer(_ path: String, _ value: JSONValue?, raw: String? = nil) {
        touched = true
        snapshot.response = ResponsePath.set(snapshot.response, path, value)
        if let raw { snapshot.raw[path] = raw } else { snapshot.raw.removeValue(forKey: path) }
        recalculate()
    }

    /// A photo question's answer is the ids of the files kept for it. What the device knows about a new file goes in
    /// first, because the engine checks its size and type when it validates.
    func setBlobs(_ path: String, ids: [String], facts: [String: BlobFacts]) {
        for (id, f) in facts { session.blobFacts[id] = f }
        let current = ResponsePath.get(snapshot.response, path)
        // A signature drawn again replaces the one the record holds; any other file question keeps what is stored.
        let replaces = !ids.isEmpty && path.contains("[") && session.model.find(String(path.split(separator: ".").last ?? ""))?.kind == .signature
        answer(path, AnswerCodec.blobAnswer(keepingStoredFrom: replaces ? nil : current, ids: ids))
    }

    /// Take the `index`th file the record already holds off a file question's answer. It leaves the record when the edit is
    /// saved; the files added in this edit stay.
    func removeStored(_ path: String, at index: Int) {
        removedStored.insert(path)
        answer(path, AnswerCodec.removingStored(ResponsePath.get(snapshot.response, path), at: index))
    }

    func addEntry(_ groupPath: String) {
        touched = true
        snapshot.response = ResponsePath.addEntry(snapshot.response, groupPath)
        // The new entry's id is made at once, so a recording started before the engine answers already names it.
        snapshot.entryIds = session.entryIds(for: snapshot.response, given: snapshot.entryIds)
        snapshot.entriesChanged = true
        recalculate()
    }

    /// Called with the files of an entry that was just removed, so the screen can take them off the device.
    var onFilesDropped: (([String]) -> Void)?

    func removeEntry(_ groupPath: String, index: Int) {
        touched = true
        // The entry's files go with it.
        let gone = session.entryBlobIds(snapshot.response, groupPath: groupPath, index: index)
        if !gone.isEmpty { onFilesDropped?(gone) }
        snapshot.response = ResponsePath.removeEntry(snapshot.response, groupPath, index)
        // The entry's id goes with it, and the ids of groups inside the entries after it move down with them.
        snapshot.entryIds = EntryIds.afterRemove(snapshot.entryIds, groupPath: groupPath, index: index)
        snapshot.entriesChanged = true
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
                var next = try await self.session.refresh(current)
                // A rule's value goes in like an answer, so a form calculation on the same field still wins.
                if let live = self.liveFill {
                    let changes = await live.changes(next.response)
                    if !changes.isEmpty {
                        var filled = next
                        for change in changes { filled.response = ResponsePath.set(filled.response, change.field, change.value) }
                        if let again = try? await self.session.refresh(filled) { next = again }
                    }
                }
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

    /// The pages worth showing now: one whose questions the engine hid all of is skipped. A form with a single
    /// page is one scroll and has no page changes.
    var shownPages: [(position: Int, page: FormPage)] {
        let all = Array(model.pages.enumerated()).map { (position: $0.offset, page: $0.element) }
        if all.count <= 1 { return all }
        let shown = all.filter { entry in
            entry.page.questions.contains { $0.kind != .skipped && snapshot.states[$0.id]?.visible != false }
        }
        return shown.isEmpty ? all : shown
    }

    /// Where the current page is among the shown ones; if it is hidden now, the next shown one, else the last.
    var currentIndex: Int {
        let pages = shownPages
        if pages.isEmpty { return 0 }
        return pages.firstIndex { $0.position >= pageKey } ?? pages.count - 1
    }

    /// After a refused submit, show the first page that has a message, unless the current page already has one.
    private func goToFirstPageWithAMessage() {
        let pages = shownPages
        guard pages.indices.contains(currentIndex) else { return }
        if pages[currentIndex].page.questions.contains(where: { hasMessage($0, prefix: "") }) { return }
        if let first = pages.first(where: { $0.page.questions.contains(where: { hasMessage($0, prefix: "") }) }) {
            pageKey = first.position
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
}
