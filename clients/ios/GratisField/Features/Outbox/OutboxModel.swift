// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// What a queued row is doing, in the words the list shows.
enum OutboxStatus: Equatable {
    case waiting, sending, failed
    /// Refused for good: a person has to look.
    case needsYou

    init(_ status: String) {
        switch status {
        case "syncing": self = .sending
        case "failed": self = .failed
        case "rejected": self = .needsYou
        default: self = .waiting
        }
    }
}

/// Why a row did not go, read from the `{code, params}` the drain stored.
struct OutboxReason: Equatable {
    var code: String
    var params: [String: String]

    init?(json: String?) {
        guard let json, case .object(let o)? = JSONValue.parse(json), let code = o["code"]?.stringValue else { return nil }
        self.code = code
        var p: [String: String] = [:]
        if case .object(let params)? = o["params"] { for (k, v) in params { p[k] = v.stringValue ?? "" } }
        self.params = p
    }

    /// True for the system's own wording of an ordinary lost or absent connection: not connected, connection lost, timed
    /// out, cannot connect, DNS failure, data or roaming off (NSURLErrorDomain -1009, -1005, -1001, -1004, -1003, -1018, -1020).
    static func isPlainOffline(_ detail: String) -> Bool {
        let lower = detail.lowercased()
        if lower.contains("appears to be offline") || lower.contains("not connected to the internet") { return true }
        guard let range = detail.range(of: #"NSURLErrorDomain error -(\d+)"#, options: .regularExpression),
              let code = Int(detail[range].split(separator: "-").last ?? "") else { return false }
        return [1009, 1018, 1020].contains(code)
    }

    /// The sentence shown for it.
    var text: String {
        let server = params["serverMessage"].flatMap { $0.isEmpty ? nil : $0 }
        switch code {
        case "sync.conflict": return server ?? String(localized: "outbox_reason_conflict")
        case "sync.serverRefused", "sync.requestFailed": return server ?? String(localized: "outbox_reason_refused")
        case "sync.serverRefusedWithStatus":
            let status = params["status"] ?? ""
            // When the portal gave no sentence of its own, the number is put in plain words.
            switch server == nil ? StatusKind(status) : .other {
            case .signIn: return String(localized: "outbox_reason_sign_in")
            case .forbidden: return String(localized: "outbox_reason_forbidden")
            case .tooLarge: return String(format: String(localized: "outbox_reason_too_large"), status)
            case .server: return String(format: String(localized: "outbox_reason_server_down"), status)
            case .other:
                return String(format: String(localized: "outbox_reason_refused_status"), server ?? String(localized: "outbox_reason_refused"), status)
            }
        case "sync.networkUnavailable": return String(localized: "outbox_reason_network")
        case "sync.networkUnavailableDetail":
            // Says what the phone was told, so "no connection" is not all a person who is online has to go on.
            // A plain "you are offline" report (-1009 and the like) says nothing a person can act on, so it is left out.
            let detail = params["error"].flatMap { $0.isEmpty || Self.isPlainOffline($0) ? nil : $0 }
            return detail.map { String(localized: "outbox_reason_network") + " (" + $0 + ")" } ?? String(localized: "outbox_reason_network")
        case "sync.unknownOp": return String(format: String(localized: "outbox_reason_unknown_op"), params["op"] ?? "")
        case "sync.liveRecordUnreadable": return String(localized: "outbox_reason_live_unreadable")
        case "sync.unexpected": return String(format: String(localized: "outbox_reason_unexpected"), params["error"] ?? "")
        default: return String(format: String(localized: "outbox_reason_other"), code)
        }
    }
}

struct SendWithoutAsk: Identifiable, Equatable {
    let row: OutboxRow
    let questions: [String]
    var id: String { row.id }
}

struct OutboxRow: Identifiable, Equatable {
    let id: String
    let collectionId: String
    let layerLabel: String
    let op: String
    let status: OutboxStatus
    let reason: OutboxReason?
    let queuedAt: String
    /// A related record held back until the parent it names has been sent (a hint for the row; the drain's rule is the engine's).
    var waitsForParent = false

    /// The last six characters of the record's id, enough to tell two of the same layer apart.
    let shortId: String
    /// What the record is called from its own values ("Trash can"), when they name it: shown instead of its layer and id.
    var title: String? = nil
    /// Refused because somebody else changed the record first: the server's version was kept beside this one.
    var conflict = false
    /// The queued edit's values, `_` keys left out.
    var queued: [ValueLine] = []
    /// What the server holds, for a conflict.
    var server: ServerVersion?

    /// A conflict needs Re-apply, not a blind resend.
    /// Fails because a file it names is not on the phone: it can be sent without that file.
    var missingFile = false

    var canReapply: Bool { conflict }
    var canRetry: Bool { !conflict && (status == .failed || status == .needsYou) }
}

/// One "name: value" line of a queued edit or a server version.
struct ValueLine: Equatable {
    var key: String
    var value: String
}

/// What the server holds for a conflicted feature.
enum ServerVersion: Equatable {
    /// Somebody deleted it in between.
    case deleted
    case values([ValueLine])
}

/// A re-apply waiting for the person's yes, with both versions to look at.
struct ReapplyPrompt: Equatable, Identifiable {
    var row: OutboxRow
    var record: QueueRecord
    var plan: ConflictReapplyPlan
    var id: String { row.id }
}

enum OutboxNotice: Equatable {
    case signedOut
    case synced(sent: Int, remaining: Int, needsYou: Int)
    case problem(String)
    case reapplied
    case stillInConflict
}

/// The outbox screen's state: this account's queued rows, and the actions on them. Mirrors Android's `OutboxController`
/// for inserts. Every rule about which rows go and when is the engine's, through `QueueDrain`.
@MainActor
final class OutboxViewModel: ObservableObject {
    @Published private(set) var rows: [OutboxRow] = []
    /// Form photos the portal refused for good: kept on the phone, shown so a person can try again or let them go.
    @Published private(set) var refusedPhotos: [BlobRecord] = []
    /// Form photos still on their way (their record is already on the portal).
    @Published private(set) var photosWaiting = 0
    @Published private(set) var armedPhoto: String?
    @Published private(set) var busy = false
    @Published private(set) var notice: OutboxNotice?
    @Published private(set) var armedDiscard: String?
    /// "Send without the missing file" was tapped: which questions lose their file, until the person confirms.
    @Published var askSendWithout: SendWithoutAsk?
    /// True when something has waited a good while, so the screen offers to save it to a file.
    @Published private(set) var offerRescue = false
    /// The saved copies, ready for the share sheet. The screen clears it when the sheet closes.
    @Published var rescueFiles: [URL] = []
    /// Files of this account still on the phone (photos, signatures, clips): what the summary sentence counts beside records.
    @Published private(set) var photosOnDevice = 0
    /// A re-apply waiting for the person's yes.
    @Published private(set) var reapply: ReapplyPrompt?

    private let db: FieldDatabase
    private let scope: () async -> AccountScope?
    private let sync: (Bool) async -> SyncResult?
    private let blobs: BlobStore?
    /// The shared engine's rules, for the one the row hint asks (does this child wait for its parent). Nil in a double.
    private let engine: DrainEngine?
    /// Builds the sender a re-apply uses (the portal client and the engine). Nil in a double: nothing can be re-applied.
    private let reapplier: (() async -> QueueDrain?)?

    init(db: FieldDatabase, blobs: BlobStore? = nil, engine: DrainEngine? = nil, reapplier: (() async -> QueueDrain?)? = nil,
         scope: @escaping () async -> AccountScope?, sync: @escaping (Bool) async -> SyncResult?) {
        self.reapplier = reapplier
        self.blobs = blobs
        self.engine = engine
        self.db = db
        self.scope = scope
        self.sync = sync
    }

    var waiting: Int { rows.filter { $0.status == .waiting || $0.status == .failed }.count }
    var sending: Int { rows.filter { $0.status == .sending }.count }
    var needsYou: Int { rows.filter { $0.status == .needsYou }.count }

    /// What a queued change is called, from the record's own values in the layer's field order (Android `OutboxModel.titleOf`).
    /// An update queues only the fields that changed, so an update or delete is named by the record as the phone holds it;
    /// an insert is named by what was queued.
    nonisolated static func title(for r: QueueRecord, fieldsJson: String?, storedFeatureJson: String?) -> String? {
        let stored = storedFeatureJson.flatMap { JSONValue.parse($0) }?["properties"]?.objectValue
        let queued = r.propertiesJson.flatMap { JSONValue.parse($0) }?.objectValue
        // Only an insert is named by what was queued. An update or delete the phone holds no record for (a live-map edit)
        // would be named by the fields it changed, so it keeps the layer and id line.
        guard let props = r.op == "insert" ? queued : stored else { return nil }
        let order = fieldsJson.map { FeatureDetails.order(fieldsJson: $0, properties: props) } ?? props.keys.sorted()
        return FeatureDetails.title(properties: props, order: order)
    }

    /// The values of a stored edit or server feature as "name: value" lines: `_` keys and empty values left out, long
    /// values cut, at most eight (Android `OutboxModel.describeProperties`). Takes a properties object or a GeoJSON Feature.
    nonisolated static func describeProperties(_ text: String?) -> [ValueLine] {
        guard let text, !text.isEmpty, let parsed = JSONValue.parse(text) else { return [] }
        return describe(parsed)
    }

    private nonisolated static func describe(_ element: JSONValue) -> [ValueLine] {
        var object = element.objectValue ?? [:]
        if let inner = element["properties"]?.objectValue { object = inner }
        return object.keys.sorted()
            .filter { !$0.hasPrefix("_") && object[$0] != .null }
            .prefix(8)
            .map { ValueLine(key: $0, value: shorten(object[$0] ?? .null)) }
    }

    private nonisolated static func shorten(_ value: JSONValue) -> String {
        let text: String
        switch value {
        case .string(let s): text = s
        case .number(let n): text = n == n.rounded() && abs(n) < 1e15 ? String(Int64(n)) : String(n)
        case .bool(let b): text = b ? "true" : "false"
        case .null: text = ""
        case .array, .object: text = value.jsonString
        }
        return text.count > 80 ? String(text.prefix(79)) + "…" : text
    }

    /// The literal JSON `null` (or nothing) means the feature is gone.
    nonisolated static func serverVersion(_ conflictCurrentJson: String?) -> ServerVersion {
        guard let text = conflictCurrentJson, !text.isEmpty, text != "null", let parsed = JSONValue.parse(text), parsed != .null else { return .deleted }
        return .values(describe(parsed))
    }

    /// A file taken for an entry of a repeating group whose place in the record is gone (the person kept the other version after
    /// a conflict, or the entry left the record some other way). It is never sent and never deleted on its own.
    nonisolated static func isStranded(_ b: BlobRecord) -> Bool {
        BlobStates.isStranded(state: b.state, failureJson: b.failureJson)
    }

    /// Save a copy of a stranded file off the phone (the share sheet) before the person decides about it. The file stays where it is.
    func keepCopy(_ photo: BlobRecord) async {
        notice = nil
        guard let source = blobs?.url(photo.id), FileManager.default.fileExists(atPath: source.path) else { return }
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("gratisgis-keep", isDirectory: true)
        try? FileManager.default.removeItem(at: dir)
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let copy = dir.appendingPathComponent(photo.fileName.isEmpty ? source.lastPathComponent : photo.fileName)
            try FileManager.default.copyItem(at: source, to: copy)
            rescueFiles = [copy]
        } catch { notice = .problem(error.localizedDescription) }
    }

    func load() async {
        guard let account = await scope() else { rows = []; refusedPhotos = []; photosWaiting = 0; photosOnDevice = 0; offerRescue = false; return }
        photosOnDevice = ((try? await db.blobs(scope: account)) ?? []).count
        let formBlobs = ((try? await db.blobs(scope: account)) ?? []).filter { $0.fieldKey != nil }
        refusedPhotos = formBlobs.filter { $0.state == BlobStates.rejected || Self.isStranded($0) }
        photosWaiting = formBlobs.filter { [BlobStates.pending, BlobStates.uploading, BlobStates.failed].contains($0.state) }.count
        let queued = (try? await db.queuedRows(scope: account)) ?? []
        var labels: [String: String] = [:]
        var fieldsByLayer: [String: String] = [:]
        for id in Set(queued.map(\.collectionId)) {
            for layer in (try? await db.layers(collectionId: id)) ?? [] {
                labels["\(layer.dataLayerId)/\(layer.layerKey)"] = layer.label
                fieldsByLayer["\(layer.dataLayerId)/\(layer.layerKey)"] = layer.fieldsJson
            }
        }
        var links: [String: [RelatedLink]] = [:]
        var unsent: [String: Set<String>] = [:]
        for id in Set(queued.map(\.collectionId)) {
            links[id] = RelatedLinks.decode(try? await db.form(id: RelatedLinks.key(id))) ?? []
            unsent[id] = Set(queued.filter { $0.collectionId == id && $0.op == "insert" }.map { RelatedLinks.normalizeKey($0.globalId) })
        }
        var built: [OutboxRow] = []
        for r in queued {
            var row = OutboxRow(id: r.id, collectionId: r.collectionId, layerLabel: labels["\(r.dataLayerId)/\(r.layerKey)"] ?? r.layerKey,
                                op: r.op, status: OutboxStatus(r.syncStatus), reason: OutboxReason(json: r.failureJson),
                                queuedAt: r.queuedAt, shortId: String(r.globalId.suffix(6)))
            row.missingFile = MissingFile.isMissing(r.failureJson)
            let stored = r.op == "insert" ? nil : (try? await db.feature(collectionId: r.collectionId, dataLayerId: r.dataLayerId, layerKey: r.layerKey, globalId: r.globalId))
            if r.syncStatus == "rejected", r.conflictCurrentJson != nil {
                row.conflict = true
                row.queued = Self.describeProperties(r.propertiesJson)
                row.server = Self.serverVersion(r.conflictCurrentJson)
            }
            row.title = r.label ?? Self.title(for: r, fieldsJson: fieldsByLayer["\(r.dataLayerId)/\(r.layerKey)"], storedFeatureJson: stored?.featureJson)
            // The same question the drain asks, answered by the same engine rule.
            if let engine, r.op == "insert" {
                row.waitsForParent = (try? await engine.waitsForParent(r, unsentInserts: unsent[r.collectionId] ?? [], links: links[r.collectionId] ?? [])) ?? false
            }
            built.append(row)
        }
        rows = built
        // A photo in a draft that is still open is not unsent work.
        let fileTimes = ((try? await db.blobs(scope: account)) ?? []).filter { $0.state != BlobStates.held }.map(\.capturedAt)
        offerRescue = RescueFile.offer(rows: built, fileTimes: fileTimes, now: Date())
    }

    /// Save what has not been sent to files a person can hand to someone else when sending will not work: one zip per
    /// collection, records as plain JSON and photos as files, then the share sheet. Only this account's rows.
    func saveRescue(now: Date = Date()) async {
        busy = true
        notice = nil
        armedDiscard = nil
        defer { busy = false }
        guard let account = await scope() else { notice = .signedOut; return }
        do {
            let rows = try await db.queuedRows(scope: account)
            let blobRows = try await db.blobs(scope: account).filter { $0.state != BlobStates.held }
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent("gratisgis-rescue", isDirectory: true)
            // Older copies hold other records: never keep more than the ones being made.
            try? FileManager.default.removeItem(at: dir)
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let ids = Array(Set(rows.map(\.collectionId) + blobRows.map(\.collectionId))).sorted()
            var made: [URL] = []
            var usedNames = Set<String>()
            for id in ids {
                let title = RescueFile.title(for: (try await db.collection(id: id))?.title)
                let input = RescueFile.Input(collectionId: id, title: title, userId: account.userId, exportedAt: now,
                                             rows: rows.filter { $0.collectionId == id }, blobs: blobRows.filter { $0.collectionId == id })
                var name = RescueFile.fileName(title: title, userId: account.userId, exportedAt: now)
                if ids.count > 1 { name = String(name.dropLast(4)) + "-" + String(id.prefix(6)) + ".zip" }
                let url = dir.appendingPathComponent(RescueFile.uniqueName(name, used: &usedNames))
                try RescueFile.write(input, to: url) { self.blobs?.url($0) ?? dir.appendingPathComponent($0) }
                made.append(url)
            }
            rescueFiles = made
        } catch { notice = .problem(error.localizedDescription) }
    }

    func syncNow() async {
        busy = true
        notice = nil
        armedDiscard = nil
        defer { busy = false }
        guard await scope() != nil else { notice = .signedOut; return }
        if let r = await sync(true) { notice = .synced(sent: r.synced, remaining: r.remaining, needsYou: r.rejected) }
        await load()
    }

    /// Put a failed or refused row back in line and send it now (a pass by the person's own press, as Android's Retry does).
    func retry(_ row: OutboxRow) async {
        armedDiscard = nil
        notice = nil
        do { _ = try await db.requeueRow(collectionId: row.collectionId, id: row.id) } catch {
            notice = .problem(error.localizedDescription)
            await load()
            return
        }
        busy = true
        defer { busy = false }
        if await scope() != nil, let r = await sync(true) { notice = .synced(sent: r.synced, remaining: r.remaining, needsYou: r.rejected) }
        await load()
    }

    /// A write that names a file this phone no longer has: take that file out of it and send the rest.
    func askSendWithoutMissing(_ row: OutboxRow) async {
        armedDiscard = nil
        notice = nil
        guard let account = await scope(),
              let record = ((try? await db.queuedRows(collectionId: row.collectionId)) ?? []).first(where: { $0.id == row.id && account.ownsQueueRow($0) }) else { return }
        let lost = await MissingFile.lostQuestions(db: db, row: record, scope: account)
        askSendWithout = SendWithoutAsk(row: row, questions: lost)
    }

    func sendWithoutMissing(_ row: OutboxRow) async {
        askSendWithout = nil
        armedDiscard = nil
        notice = nil
        guard let account = await scope(),
              let record = ((try? await db.queuedRows(collectionId: row.collectionId)) ?? []).first(where: { $0.id == row.id && account.ownsQueueRow($0) }) else { return }
        if await MissingFile.sendWithout(db: db, row: record, scope: account) { await retry(row) } else { await load() }
    }

    /// Discard asks twice: the first tap arms the row, the second throws it away. Only a refused row goes.
    func discardTapped(_ row: OutboxRow) async {
        if armedDiscard != row.id {
            armedDiscard = row.id
            notice = nil
            return
        }
        armedDiscard = nil
        do {
            if let gone = try await db.discardRefusedRow(collectionId: row.collectionId, id: row.id) {
                // The files that were waiting to go with the record go too.
                // Held files belong to an unfinished edit of the record, never to the write that was thrown away: an update
                // leaves them; a refused insert takes the record, and the edit kept for it, with it.
                let account = await scope()
                await blobs?.deleteAll(collectionId: gone.collectionId, dataLayerId: gone.dataLayerId, layerKey: gone.layerKey, globalId: gone.globalId,
                                       keepingEntryFiles: true, keepingHeld: gone.op != "insert", forgettingEditOf: gone.op == "insert" ? account : nil)
                // A file only that write named has no place left: set it aside now, with no network.
                if let account = await scope() { await EntryFileSweep.local(db: db, blobs: blobs, collectionId: gone.collectionId, scope: account) }
            }
        } catch { notice = .problem(error.localizedDescription) }
        await load()
    }

    /// Works out what a re-apply would write and shows it with both versions.
    func prepareReapply(_ row: OutboxRow) async {
        busy = true
        notice = nil
        armedDiscard = nil
        reapply = nil
        defer { busy = false }
        guard let account = await scope(), let drain = await reapplier?(),
              let record = ((try? await db.queuedRows(collectionId: row.collectionId)) ?? []).first(where: { $0.id == row.id && account.ownsQueueRow($0) }) else {
            notice = .signedOut
            return
        }
        let plan = await drain.reapplyPlan(for: record)
        if case .unavailable(let reason) = plan {
            notice = .problem(reason)
        } else {
            reapply = ReapplyPrompt(row: row, record: record, plan: plan)
        }
    }

    func dismissReapply() { reapply = nil }

    func confirmReapply() async {
        guard let prompt = reapply else { return }
        reapply = nil
        busy = true
        notice = nil
        defer { busy = false }
        guard let account = await scope(), let drain = await reapplier?() else { notice = .signedOut; return }
        do {
            let outcome = try await drain.reapply(prompt.record, plan: prompt.plan, scope: account)
            notice = outcome == .cleared ? .reapplied : .stillInConflict
        } catch { notice = .problem(AppModel.describe(error)) }
        await load()
    }

    /// Put a refused photo back in line and send it now.
    func retryPhoto(_ photo: BlobRecord) async {
        armedPhoto = nil
        notice = nil
        do { try await db.settleBlob(id: photo.id, state: BlobStates.pending, retryCount: 0, failureJson: nil, attemptAt: nil) } catch {
            notice = .problem(error.localizedDescription)
            await load()
            return
        }
        busy = true
        defer { busy = false }
        if await scope() != nil, let r = await sync(true) { notice = .synced(sent: r.synced, remaining: r.remaining, needsYou: r.rejected) }
        await load()
    }

    /// Discard asks twice, as it does for a record.
    func discardPhotoTapped(_ photo: BlobRecord) async {
        if armedPhoto != photo.id {
            armedPhoto = photo.id
            notice = nil
            return
        }
        armedPhoto = nil
        await blobs?.delete(photo.id)
        await load()
    }
}
