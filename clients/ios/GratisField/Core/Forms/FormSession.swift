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
    /// answers are blob ids. Only top-level and plain-group questions can be one: inside a repeating group they
    /// are web rows.
    let blobIds: [String]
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
        fullSchema = schema
        let geometryId = schema["geometryQuestionId"]?.stringValue
        engineSchema = keepGeometryQuestion ? schema : FormModelParser.withoutQuestion(schema, id: geometryId)
        model = FormModelParser.parse(schema, keepGeometryQuestion: keepGeometryQuestion)
        blobIds = Self.collect(model.questions) { Self.blobKinds.contains($0.kind) }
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
        try await refresh(FormSnapshot(response: initial))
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
        return try await refresh(next)
    }

    /// Let the engine recalculate and re-read visibility and, once a submit was tried, the messages.
    func refresh(_ snap: FormSnapshot) async throws -> FormSnapshot {
        let calculated = try await engine.applyCalculations(form: engineSchema, response: snap.response)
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
        let pruned = try await engine.pruneHidden(form: engineSchema, response: settled.response)
        var blobs: [String: [String]] = [:]
        for id in blobIds {
            let ids = AnswerCodec.toBlobIds(pruned[id])
            if !ids.isEmpty { blobs[id] = ids }
        }
        let properties = pruned.filter { !blobIds.contains($0.key) }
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
        for id in standInIds {
            guard let current = response[id] else { continue }
            var items: [JSONValue] = []
            if case .array(let ids) = current {
                for el in ids {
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
            out[id] = .array(items)
        }
        return out
    }

    private static func messages(_ issues: [ValidationIssue]) -> [String: String] {
        var grouped: [String: [String]] = [:]
        for i in issues { grouped[i.path, default: []].append(i.message) }
        return grouped.mapValues { $0.joined(separator: " ") }
    }

    private static func collect(_ qs: [FormQuestion], _ pick: (FormQuestion) -> Bool) -> [String] {
        var out: [String] = []
        for q in qs {
            if pick(q) { out.append(q.id) }
            out.append(contentsOf: collect(q.children, pick))
        }
        return out
    }
}
