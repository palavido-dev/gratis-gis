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
    private static let blobKinds: Set<QuestionKind> = [.photo, .signature, .audio, .file]

    /// The schema the engine evaluates: the map supplies the geometry, so the form's own location question is
    /// removed, as the web field app does (`withoutMapGeometryQuestion`).
    let engineSchema: JSONObject
    /// The schema as saved, for the version gate (it walks everything, the location question included).
    private let fullSchema: JSONObject
    let model: FormModel
    private let engine: FormEngine

    /// The ids of the questions whose answer is files kept on the device (photo, signature, audio, file): their
    /// answers are blob ids. Only top-level and plain-group questions are listed here; those inside a repeating
    /// group's entries have a path of their own, see `blobSlots`.
    let blobIds: [String]
    /// Whether the entries of a repeating group get ids (see `EntryIds`) their new files are keyed to: a session that makes
    /// a record or edits one does, the read-only readout of a record does not. What an entry already holds stays in its answer.
    let entryFiles: Bool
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
    init(schema: JSONObject, engine: FormEngine, keepGeometryQuestion: Bool = false, entryFiles: Bool = false) {
        self.engine = engine
        self.entryFiles = entryFiles
        fullSchema = schema
        let geometryId = schema["geometryQuestionId"]?.stringValue
        engineSchema = keepGeometryQuestion ? schema : FormModelParser.withoutQuestion(schema, id: geometryId)
        model = FormModelParser.parse(schema, keepGeometryQuestion: keepGeometryQuestion)
        blobIds = Self.collect(model.questions) { Self.blobKinds.contains($0.kind) }
        entryBlobQuestionIds = Set(Self.collectInRepeats(model.questions, inside: false) { Self.blobKinds.contains($0.kind) })
        photoIds = Self.collect(model.questions) { $0.kind == .photo }
        standInIds = Set(Self.collect(model.questions) { $0.kind == .signature || $0.kind == .audio || $0.kind == .file })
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

    /// Start from `initial` (a restored draft or empty).
    func open(_ initial: JSONObject) async throws -> FormSnapshot {
        try await refresh(FormSnapshot(response: entryFiles ? EntryIds.assign(initial, model.questions) : initial))
    }

    /// One place a file answer can sit: the answer path and the question.
    struct BlobSlot: Equatable {
        var path: String
        var question: FormQuestion
    }

    /// Every place in `response` where a file question is answered, including each entry of a repeating group. An
    /// entry's files are stored under `EntryIds.keyFor`, so removing an earlier entry leaves them with their own.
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

    /// The key a question's files are kept under: the answer path for a top-level question, and for an answer inside an
    /// entry the entry's own id, so removing an earlier entry cannot give its files to another entry.
    func entryKey(_ response: JSONObject, _ path: String) -> String {
        entryFiles ? (EntryIds.keyFor(response, path) ?? path) : path
    }

    /// The files held by entry `index` of the group at `groupPath` (and any group inside it), for deleting with the entry.
    func entryBlobIds(_ response: JSONObject, groupPath: String, index: Int) -> [String] {
        let prefix = "\(groupPath)[\(index)]."
        return blobSlots(response).filter { $0.path.hasPrefix(prefix) }.flatMap { AnswerCodec.toBlobIds(ResponsePath.get(response, $0.path)) }
    }

    /// `response` with an id on each entry that has none (a no-op for a session that keeps no entry files).
    func withEntryIds(_ response: JSONObject) -> JSONObject {
        entryFiles ? EntryIds.assign(response, model.questions) : response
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
        next.response = withEntryIds(ResponsePath.addEntry(snap.response, groupPath))
        return try await refresh(next)
    }

    /// Remove entry `index` of the repeating group at `groupPath`; later entries move up.
    func removeEntry(_ snap: FormSnapshot, groupPath: String, index: Int) async throws -> FormSnapshot {
        var next = snap
        next.response = ResponsePath.removeEntry(snap.response, groupPath, index)
        // Typed text is kept by path, and the paths after the removed entry now name other answers.
        next.raw = snap.raw.filter { !$0.key.hasPrefix("\(groupPath)[") }
        return try await refresh(next)
    }

    /// Let the engine recalculate and re-read visibility and, once a submit was tried, the messages.
    func refresh(_ snap: FormSnapshot) async throws -> FormSnapshot {
        // The engine hands back what it knows; the entries' ids are put back so a file stays with its entry.
        var calculated = try await engine.applyCalculations(form: engineSchema, response: snap.response)
        // (In an edit of a record not yet sent too: without them its held files would find no entry.)
        calculated = EntryIds.carry(from: snap.response, to: calculated)
        let states = try await engine.state(form: engineSchema, response: calculated)
        var next = snap
        next.response = calculated
        next.states = Dictionary(states.map { ($0.path, $0) }, uniquingKeysWith: { _, last in last })
        // Once the respondent has tried to submit, messages follow edits.
        if snap.submitAttempted {
            let issues = try await engine.validate(form: engineSchema, response: engineView(calculated))
            next.errors = Self.messages(issues)
        }
        return next
    }

    func submit(_ snap: FormSnapshot) async throws -> SubmitOutcome {
        var start = snap
        start.submitAttempted = false
        let settled = try await refresh(start)
        let issues = try await engine.validate(form: engineSchema, response: engineView(settled.response))
        if !issues.isEmpty {
            var invalid = settled
            invalid.submitAttempted = true
            invalid.errors = Self.messages(issues)
            return .invalid(invalid)
        }
        // The engine's pruning keeps only what it knows, so the entries' ids are put back on the result.
        var pruned = try await engine.pruneHidden(form: engineSchema, response: settled.response)
        pruned = EntryIds.carry(from: settled.response, to: pruned)
        let slots = blobSlots(pruned)
        var blobs: [String: [String]] = [:]
        for slot in slots {
            let ids = AnswerCodec.toBlobIds(ResponsePath.get(pruned, slot.path))
            if !ids.isEmpty { blobs[slot.path] = ids }
        }
        // The files travel as attachments, not as an answer: out of the record, in an entry as at the top.
        var properties = pruned.filter { !blobIds.contains($0.key) }
        // What an entry already holds on the portal (descriptors) stays in its answer; only new files travel apart.
        for slot in slots where slot.path.contains("[") {
            let stored = AnswerCodec.storedDescriptors(ResponsePath.get(pruned, slot.path))
            properties = ResponsePath.set(properties, slot.path, stored.isEmpty ? nil : .array(stored))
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
        // Entry ids are the phone's own: the engine never reads them. They are carried in every session.
        if standInIds.isEmpty { return EntryIds.strip(response) }
        var out = EntryIds.strip(response)
        for slot in blobSlots(out) {
            let kind = slot.question.kind
            guard kind == .signature || kind == .audio || kind == .file, let current = ResponsePath.get(out, slot.path) else { continue }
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
