// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Everything the screen draws, as one value.
struct FormSnapshot: Equatable {
    var response: JSONObject = [:]
    /// Text as typed in number boxes, so "1." survives until it is a number. Keyed by answer path.
    var raw: [String: String] = [:]
    var states: [String: QuestionState] = [:]
    /// Validation messages by question path; shown once a submit was tried.
    var errors: [String: String] = [:]
    var submitAttempted = false
    /// A stable id for each entry of each repeating group, by group path (see `EntryIds`). Never part of `response`:
    /// nothing the engine, a check, a comparison or a send reads contains them.
    var entryIds: [String: [String]] = [:]
    /// The token of the family these `entryIds` belong to (see `EntryIds.newLineage`). A form that opens with no usable
    /// stored ids makes a new one; ids read from storage keep theirs. Empty only on a snapshot that was never opened.
    var entryLineage = ""
}

enum SubmitOutcome: Equatable {
    /// The form did not validate; the snapshot carries the messages.
    case invalid(FormSnapshot)
    /// `properties` is the engine's `pruneHidden` result without the answers kept as files (photos, signatures,
    /// audio, files). Those travel as attachments, not as a column, so they are returned apart in `blobs`
    /// (question id to blob ids).
    case valid(snapshot: FormSnapshot, properties: JSONObject, blobs: [String: [String]])
}

/// A kept file's name, type and size as the device holds it.
struct BlobFacts: Equatable {
    var fileName: String
    var mimeType: String
    var sizeBytes: Int64
}

/// One open form: the cached schema, the engine, and the operations the screen needs. Immutable snapshots in,
/// snapshots out, so the view model owns the only mutable state. Mirrors Android's `FormSession`.
final class FormSession {
    private static let blobKinds: Set<QuestionKind> = [.photo, .signature, .audio, .video, .file]

    /// The schema the engine evaluates: the map supplies the geometry, so the form's own location question is
    /// removed, as the web field app does (`withoutMapGeometryQuestion`).
    private(set) var engineSchema: JSONObject
    /// The schema as saved, for the version gate (it walks everything, the location question included).
    private var fullSchema: JSONObject
    private(set) var model: FormModel
    /// The answers the record holds, for a record being edited. A path or area that is exactly the stored one is not held
    /// to the shape rules again (see `withoutUnchangedShapes`), so a record whose stored shape the form would no longer
    /// accept can still be saved with other changes.
    var stored: JSONObject?
    private let keepGeometryQuestion: Bool
    private let engine: FormEngine

    /// The ids of the questions whose answer is files kept on the device (photo, signature, audio, file): their
    /// answers are blob ids. Only top-level and plain-group questions are listed here; those inside a repeating
    /// group's entries have a path of their own, see `blobSlots`.
    let blobIds: [String]
    /// The ids of the file questions inside repeating groups (answered in an entry, not at the top).
    let entryBlobQuestionIds: Set<String>
    /// The photo questions among `blobIds`, for a screen that only handles photos (editing an existing feature).
    let photoIds: [String]
    /// Blob questions whose engine check needs an attachment object, not an id.
    private let standInIds: Set<String>

    /// What the device knows about each attached file, by blob id: its real type and size. The engine checks a
    /// question's `maxBytes` and file types against these, so they must be current before a validate.
    var blobFacts: [String: BlobFacts] = [:]

    /// With `keepGeometryQuestion` (a record added from a form with no map) the form's location question stays: it is
    /// how the person places the record.
    init(schema: JSONObject, engine: FormEngine, keepGeometryQuestion: Bool = false) {
        self.engine = engine
        self.keepGeometryQuestion = keepGeometryQuestion
        fullSchema = schema
        let geometryId = schema["geometryQuestionId"]?.stringValue
        engineSchema = keepGeometryQuestion ? schema : FormModelParser.withoutQuestion(schema, id: geometryId)
        model = FormModelParser.parse(schema, keepGeometryQuestion: keepGeometryQuestion)
        blobIds = Self.collect(model.questions) { Self.blobKinds.contains($0.kind) }
        entryBlobQuestionIds = Set(Self.collectInRepeats(model.questions, inside: false) { Self.blobKinds.contains($0.kind) })
        photoIds = Self.collect(model.questions) { $0.kind == .photo }
        standInIds = Set(Self.collect(model.questions) { $0.kind == .signature || $0.kind == .audio || $0.kind == .video || $0.kind == .file })
    }

    /// The pick lists the form still refers to that have no choices in it yet (the phone did not hold them).
    var pendingPickListIds: [String] { PickListResolver.referencedIds(fullSchema) }

    /// Put in the choices of lists that arrived after the form opened. Questions that already have choices are left
    /// alone, so the answers so far and the file questions stay as they are. The caller recalculates.
    func fillPickLists(_ lists: [String: [FormChoice]]) {
        guard !lists.isEmpty else { return }
        let filled = PickListResolver.resolve(fullSchema, lists: lists)
        fullSchema = filled
        let geometryId = filled["geometryQuestionId"]?.stringValue
        engineSchema = keepGeometryQuestion ? filled : FormModelParser.withoutQuestion(filled, id: geometryId)
        model = FormModelParser.parse(filled, keepGeometryQuestion: keepGeometryQuestion)
    }

    /// A form stamped with, or needing, a newer engine than this build carries is not evaluated. The server
    /// stamps `requiredEngineVersion` on save; the engine's own `form.requirement` covers forms saved before the
    /// stamp and anything this build does not recognise (an unreadable answer counts as "too new").
    /// Returns the message to show, or nil when the form can be filled. Mirrors Android's `engineGate`.
    func engineGate(requiredVersion: Int?) async -> String? {
        let walked = await engine.requirement(form: fullSchema) ?? Int.max
        let needed = max(requiredVersion ?? 0, walked)
        let have = engine.engineVersion
        guard needed > have else { return nil }
        let shown = needed == Int.max ? have + 1 : needed
        return String(format: String(localized: "form_needs_update"), shown, have)
    }

    /// Start from `initial` (a restored draft, a record being edited, or empty). A file of an entry that a waiting write
    /// of the record names (a placeholder) opens as the plain id of the file on the phone, as a draft's does.
    func open(_ initial: JSONObject, entryIds: [String: [String]] = [:], lineage: String? = nil) async throws -> FormSnapshot {
        let response = PendingFiles.toIds(initial)
        // Stored ids keep their token only if they are all still good: when opening has to replace a missing, empty or
        // repeated id, or the stored ids do not match the entries, the old ids cannot be trusted and this is a new family.
        var family = EntryIds.newLineage()
        if let lineage, !entryIds.isEmpty, self.entryIds(for: response, given: entryIds) == entryIds { family = lineage }
        return try await refresh(FormSnapshot(response: response, entryIds: entryIds, entryLineage: family))
    }

    /// The ids of the entries of every repeating group in `response`, fitted to the entries there are: an id that is text
    /// and not repeated in its group is kept, a missing, empty or repeated one is replaced, and no entry is moved.
    func entryIds(for response: JSONObject, given: [String: [String]]) -> [String: [String]] {
        var out: [String: [String]] = [:]
        func walk(_ qs: [FormQuestion], _ node: JSONObject, _ prefix: String) {
            for q in qs {
                if q.kind == .group {
                    walk(q.children, node, prefix)
                } else if q.kind == .repeatGroup, case .array(let list)? = node[q.id] {
                    let path = "\(prefix)\(q.id)"
                    if !list.isEmpty { out[path] = EntryIds.fit(given[path], size: list.count) }
                    for (i, el) in list.enumerated() {
                        if case .object(let entry) = el { walk(q.children, entry, "\(path)[\(i)].") }
                    }
                }
            }
        }
        walk(model.questions, response, "")
        return out
    }

    /// One place a file answer can sit: the answer path and the question.
    struct BlobSlot: Equatable {
        var path: String
        var question: FormQuestion
    }

    /// Every place in `response` where a file question is answered, including each entry of a repeating group.
    func blobSlots(_ response: JSONObject) -> [BlobSlot] {
        var out: [BlobSlot] = []
        func walk(_ qs: [FormQuestion], _ node: JSONObject, _ prefix: String) {
            for q in qs {
                if Self.blobKinds.contains(q.kind) {
                    out.append(BlobSlot(path: prefix + q.id, question: q))
                } else if q.kind == .group {
                    walk(q.children, node, prefix)
                } else if q.kind == .repeatGroup, case .array(let list)? = node[q.id] {
                    for (i, el) in list.enumerated() {
                        if case .object(let entry) = el { walk(q.children, entry, "\(prefix)\(q.id)[\(i)].") }
                    }
                }
            }
        }
        walk(model.questions, response, "")
        return out
    }

    /// The files held by entry `index` of the group at `groupPath` (and any group inside it), for deleting with the entry.
    func entryBlobIds(_ response: JSONObject, groupPath: String, index: Int) -> [String] {
        let prefix = "\(groupPath)[\(index)]."
        return blobSlots(response).filter { $0.path.hasPrefix(prefix) }.flatMap { AnswerCodec.toBlobIds(ResponsePath.get(response, $0.path)) }
    }

    /// `to` with the answers to file questions inside entries put back from `from`, for a result that was rebuilt by
    /// rules or pruning (which keep only what they know): a file an entry holds, stored or still on the phone, stays.
    func keepEntryFiles(from: JSONObject, to: JSONObject) -> JSONObject {
        var out = to
        for slot in blobSlots(from) where slot.path.contains("[") {
            guard let v = ResponsePath.get(from, slot.path), ResponsePath.get(out, slot.path) != v else { continue }
            out = ResponsePath.set(out, slot.path, v)
        }
        return out
    }

    /// Store one answer (nil clears it), then let the engine recalculate. `path` is the question id, or
    /// `group[1].child` for an answer inside a repeating group's entry.
    func set(_ snap: FormSnapshot, path: String, value: JSONValue?, rawText: String? = nil) async throws -> FormSnapshot {
        var next = snap
        next.response = ResponsePath.set(snap.response, path, value)
        if let rawText { next.raw[path] = rawText } else { next.raw.removeValue(forKey: path) }
        return try await refresh(next)
    }

    /// Add an empty entry to the repeating group at `groupPath`.
    func addEntry(_ snap: FormSnapshot, groupPath: String) async throws -> FormSnapshot {
        var next = snap
        next.response = ResponsePath.addEntry(snap.response, groupPath)
        return try await refresh(next)
    }

    /// Remove entry `index` of the repeating group at `groupPath`; later entries move up.
    func removeEntry(_ snap: FormSnapshot, groupPath: String, index: Int) async throws -> FormSnapshot {
        var next = snap
        next.response = ResponsePath.removeEntry(snap.response, groupPath, index)
        // Typed text is kept by path, and the paths after the removed entry now name other answers.
        next.raw = snap.raw.filter { !$0.key.hasPrefix("\(groupPath)[") }
        // The removed entry's id goes with it, and the ids of groups inside the entries after it move down with them.
        next.entryIds = EntryIds.afterRemove(snap.entryIds, groupPath: groupPath, index: index)
        return try await refresh(next)
    }

    /// Let the engine recalculate and re-read visibility and, once a submit was tried, the messages.
    func refresh(_ snap: FormSnapshot) async throws -> FormSnapshot {
        let calculated = try await engine.applyCalculations(form: engineSchema, response: snap.response)
        let states = try await engine.state(form: engineSchema, response: calculated)
        var next = snap
        next.response = calculated
        next.entryIds = entryIds(for: calculated, given: snap.entryIds)
        next.states = Dictionary(states.map { ($0.path, $0) }, uniquingKeysWith: { _, last in last })
        // Once the respondent has tried to submit, messages follow edits.
        if snap.submitAttempted {
            let issues = withoutUnchangedShapes(try await engine.validate(form: engineSchema, response: engineView(calculated)), response: calculated)
            next.errors = Self.messages(issues)
        }
        return next
    }

    /// `issues` without those for a path or area equal to the one the record already holds. An answer that is missing is
    /// never "unchanged", so a required path or area still has to be there.
    /// The engine's message for a required question left empty. Must stay in step with packages/form-schema `REQUIRED_MESSAGE`; the issues are filtered before they are translated.
    static let requiredMessage = "This field is required."

    func withoutUnchangedShapes(_ issues: [ValidationIssue], response: JSONObject) -> [ValidationIssue] {
        guard let before = stored else { return issues }
        return issues.filter { issue in
            // "Required" is never an unchanged-shape error: an answer that counts as empty still has to be given.
            if issue.message == Self.requiredMessage { return true }
            var leaf = issue.path.split(separator: ".").last.map(String.init) ?? issue.path
            if let bracket = leaf.firstIndex(of: "[") { leaf = String(leaf[..<bracket]) }
            guard let type = model.find(leaf)?.type, type == "geotrace" || type == "geoshape" || type == "area-buffer" || type == "pick-feature" || type == "route" else { return true }
            guard let now = ResponsePath.get(response, issue.path), now != .null else { return true }
            return now != ResponsePath.get(before, issue.path)
        }
    }

    func submit(_ snap: FormSnapshot) async throws -> SubmitOutcome {
        var start = snap
        start.submitAttempted = false
        let settled = try await refresh(start)
        let issues = withoutUnchangedShapes(try await engine.validate(form: engineSchema, response: engineView(settled.response)), response: settled.response)
        if !issues.isEmpty {
            var invalid = settled
            invalid.submitAttempted = true
            invalid.errors = Self.messages(issues)
            return .invalid(invalid)
        }
        let pruned = try await engine.pruneHidden(form: engineSchema, response: settled.response)
        let slots = blobSlots(pruned)
        var blobs: [String: [String]] = [:]
        for slot in slots {
            let ids = AnswerCodec.toBlobIds(ResponsePath.get(pruned, slot.path))
            if !ids.isEmpty { blobs[slot.path] = ids }
        }
        // The files travel as attachments, not as an answer: out of the record, in an entry as at the top.
        var properties = pruned.filter { !blobIds.contains($0.key) }
        // What an entry already holds on the portal (descriptors) stays in its answer, and each file still on the phone is
        // named by a placeholder where the person left it. The file is uploaded at send and the placeholder becomes its
        // descriptor.
        for slot in slots where slot.path.contains("[") {
            let stored = AnswerCodec.storedDescriptors(ResponsePath.get(pruned, slot.path))
            let held = AnswerCodec.toBlobIds(ResponsePath.get(pruned, slot.path)).map(PendingFiles.placeholder)
            properties = ResponsePath.set(properties, slot.path, stored.isEmpty && held.isEmpty ? nil : .array(stored + held))
        }
        var done = settled
        done.submitAttempted = true
        done.errors = [:]
        return .valid(snapshot: done, properties: properties, blobs: blobs)
    }

    /// The response as the engine's `form.validate` reads it. A signature, audio or file answer is a list of
    /// attachment objects there, and on the phone it is the ids of files not uploaded yet, so each id is shown
    /// as an attachment whose address is the private storage route. The engine still makes every call: this only
    /// gives it the shape it checks. The stand-ins are never saved.
    private func engineView(_ response: JSONObject) -> JSONObject {
        if standInIds.isEmpty { return response }
        var out = response
        for slot in blobSlots(out) {
            let kind = slot.question.kind
            guard kind == .signature || kind == .audio || kind == .video || kind == .file, let current = ResponsePath.get(out, slot.path) else { continue }
            var items: [JSONValue] = []
            if case .array(let ids) = current {
                for el in ids {
                    // A file the portal already holds is shown to the engine as it is.
                    if case .object = el { items.append(el); continue }
                    let text = el.stringValue ?? ""
                    let facts = blobFacts[text]
                    items.append(.object([
                        "name": .string(facts?.fileName ?? text),
                        "mimeType": .string(facts?.mimeType ?? "application/octet-stream"),
                        "sizeBytes": .number(Double(facts?.sizeBytes ?? 0)),
                        "url": .string("/api/portal/storage/pending/\(text)"),
                    ]))
                }
            }
            out = ResponsePath.set(out, slot.path, .array(items))
        }
        return out
    }

    private static func messages(_ issues: [ValidationIssue]) -> [String: String] {
        var grouped: [String: [String]] = [:]
        for i in issues { grouped[i.path, default: []].append(i.message) }
        return grouped.mapValues { $0.joined(separator: " ") }
    }

    /// The ids of `qs` that `pick` takes, through plain groups; a repeating group's entries are not walked.
    private static func collect(_ qs: [FormQuestion], _ pick: (FormQuestion) -> Bool) -> [String] {
        var out: [String] = []
        for q in qs {
            if pick(q) { out.append(q.id) }
            if q.kind != .repeatGroup { out.append(contentsOf: collect(q.children, pick)) }
        }
        return out
    }

    /// The ids of the questions `pick` takes that sit inside a repeating group.
    private static func collectInRepeats(_ qs: [FormQuestion], inside: Bool, _ pick: (FormQuestion) -> Bool) -> [String] {
        var out: [String] = []
        for q in qs {
            if inside, pick(q) { out.append(q.id) }
            out.append(contentsOf: collectInRepeats(q.children, inside: inside || q.kind == .repeatGroup, pick))
        }
        return out
    }
}
