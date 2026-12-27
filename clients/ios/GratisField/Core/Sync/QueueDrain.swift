// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The two portal calls an insert needs. A protocol so the drain's rules can be tested without a network.
protocol FeatureWriteAPI {
    func insertFeature(dataLayerId: String, layerKey: String, collectionId: String, globalId: String,
                       geometry: JSONValue?, properties: JSONValue) async throws
    func featuresByEntity(dataLayerId: String, layerKey: String, collectionId: String, globalId: String) async throws -> Data
    func patchFeature(dataLayerId: String, layerKey: String, collectionId: String, globalId: String, properties: JSONValue,
                      geometry: JSONValue?, baseObservationId: String?, checkOnly: Bool) async throws -> Data?
    /// `deleteRelated` confirms that the feature's related records go with it (the portal refuses without it).
    func deleteFeature(dataLayerId: String, layerKey: String, collectionId: String, globalId: String,
                       baseObservationId: String?, checkOnly: Bool, deleteRelated: Bool) async throws
    /// `POST /api/storage/presign-upload` for a feature attachment.
    func presignUpload(contentType: String, sizeBytes: Int64) async throws -> PresignedUpload
    /// `PUT` the bytes to the signed URL. The portal's token must never go to the storage host.
    func putPresigned(uploadUrl: String, data: Data, contentType: String) async throws
    /// The same for a file on disk, sent as a stream: a video is never read whole into memory.
    func putPresignedFile(uploadUrl: String, file: URL, contentType: String) async throws
    /// `POST .../features/{globalId}/attachments`: register a stored file as a layer attachment of an existing feature.
    func registerAttachment(dataLayerId: String, layerKey: String, globalId: String, fileName: String, mime: String,
                            sizeBytes: Int64, storageKey: String, storageUrl: String) async throws
    /// `PATCH .../features/{globalId}/photos`: add photos to a record this person created, after the record went without
    /// them. `answers` maps a photo question to the descriptors to append; the portal adds the ones whose key is not there
    /// yet and changes nothing else. Answers with the record as the portal now holds it, when it sends one.
    func addFormPhotos(dataLayerId: String, layerKey: String, collectionId: String, globalId: String, answers: JSONValue) async throws -> Data?
    /// `DELETE .../features/{globalId}/attachments/{attachmentId}`.
    func deleteAttachment(dataLayerId: String, layerKey: String, globalId: String, attachmentId: String, collectionId: String) async throws
}

/// A test double that only sends inserts need not know the other routes.
extension FeatureWriteAPI {
    func putPresignedFile(uploadUrl: String, file: URL, contentType: String) async throws {
        try await putPresigned(uploadUrl: uploadUrl, data: try Data(contentsOf: file), contentType: contentType)
    }
    func addFormPhotos(dataLayerId: String, layerKey: String, collectionId: String, globalId: String, answers: JSONValue) async throws -> Data? {
        throw PortalError.server(status: 501, message: "addFormPhotos is not available")
    }
    func deleteAttachment(dataLayerId: String, layerKey: String, globalId: String, attachmentId: String, collectionId: String) async throws {
        throw PortalError.server(status: 501, message: "deleteAttachment is not available")
    }
    func registerAttachment(dataLayerId: String, layerKey: String, globalId: String, fileName: String, mime: String,
                            sizeBytes: Int64, storageKey: String, storageUrl: String) async throws {
        throw PortalError.server(status: 501, message: "registerAttachment is not available")
    }
    func patchFeature(dataLayerId: String, layerKey: String, collectionId: String, globalId: String, properties: JSONValue,
                      geometry: JSONValue?, baseObservationId: String?, checkOnly: Bool) async throws -> Data? {
        throw PortalError.server(status: 501, message: "patchFeature is not available")
    }
    func deleteFeature(dataLayerId: String, layerKey: String, collectionId: String, globalId: String,
                       baseObservationId: String?, checkOnly: Bool, deleteRelated: Bool) async throws {
        throw PortalError.server(status: 501, message: "deleteFeature is not available")
    }
}

/// Where to put a file, and where it will be.
struct PresignedUpload: Decodable, Equatable {
    var uploadUrl: String
    var key: String
    var publicUrl: String
    /// The server's cap for this kind, so an over-cap file is refused before it is sent.
    var maxBytes: Int64?
}

/// The engine's replay policy: which rows go this pass, whether a refusal is final, whose row it is.
protocol DrainEngine {
    /// The ids of the rows to send now: at most one per feature, the oldest, and only when it is claimable.
    func chainHeads(rows: [QueueRecord], nowMs: Double, ignoreBackoff: Bool) async throws -> [String]
    /// `done`, `retry` or `rejected` for a failed status code.
    func outcome(status: Int, op: String, code: String?) async throws -> String
    func isOwnedBy(_ row: QueueRecord, userId: String) async throws -> Bool
    /// A 409 on a replayed update whose `current` already holds the queued values is this device's own write whose answer
    /// was lost (`sync.isOwnEditEcho`).
    func isOwnEditEcho(geometry: JSONValue?, properties: JSONValue, current: JSONValue) async throws -> Bool
    /// `queue.isClaimable` for a captured file shaped like a queued row: the same retry ladder, stale-claim time and
    /// "Sync now skips the wait" rule (`ignoreBackoff`).
    func isClaimable(file: BlobRecord, status: String, nowMs: Double, ignoreBackoff: Bool) async throws -> Bool
    /// `queue.waitsForParent`: an insert into a related table waits while the parent it names is an insert still in the
    /// queue (`unsentInserts` are their global ids). The rule is the shared engine's, so the apps cannot drift apart.
    func waitsForParent(_ row: QueueRecord, unsentInserts: Set<String>, links: [RelatedLink]) async throws -> Bool
}

/// A double that has no engine sends every file the state allows.
extension DrainEngine {
    func isClaimable(file: BlobRecord, status: String, nowMs: Double, ignoreBackoff: Bool) async throws -> Bool { true }
    func waitsForParent(_ row: QueueRecord, unsentInserts: Set<String>, links: [RelatedLink]) async throws -> Bool { false }
}

struct FieldEngineDrain: DrainEngine {
    let engine: FieldEngine

    private static func engineRow(_ r: QueueRecord) -> JSONValue {
        var o: JSONObject = [
            "id": .string(r.id), "dataLayerId": .string(r.dataLayerId), "layerKey": .string(r.layerKey), "globalId": .string(r.globalId),
            "queuedAt": .string(r.queuedAt), "syncStatus": .string(r.syncStatus),
        ]
        if let t = r.lastAttemptAt { o["lastAttemptAt"] = .string(t) }
        if let n = r.retryCount { o["retryCount"] = .number(Double(n)) }
        return .object(o)
    }

    func chainHeads(rows: [QueueRecord], nowMs: Double, ignoreBackoff: Bool) async throws -> [String] {
        let args: JSONValue = .object([
            "rows": .array(rows.map(Self.engineRow)), "nowMs": .number(nowMs),
            "options": .object(["ignoreBackoff": .bool(ignoreBackoff)]),
        ])
        guard case .array(let heads) = try await engine.callJSON("queue.chainHeads", args) else { return [] }
        return heads.compactMap { $0["id"]?.stringValue }
    }

    func outcome(status: Int, op: String, code: String?) async throws -> String {
        var o: JSONObject = ["status": .number(Double(status)), "op": .string(op)]
        if let code { o["code"] = .string(code) }
        return try await engine.callJSON("sync.outcome", .object(o)).stringValue ?? "retry"
    }

    func waitsForParent(_ row: QueueRecord, unsentInserts: Set<String>, links: [RelatedLink]) async throws -> Bool {
        guard row.op == "insert", !links.isEmpty, !unsentInserts.isEmpty else { return false }
        let linkArgs: [JSONValue] = links.map {
            .object(["dataLayerId": .string($0.dataLayerId), "childLayerKey": .string($0.childLayerKey), "fkColumn": .string($0.fkColumn)])
        }
        let args: JSONValue = .object([
            "row": .object(["op": .string(row.op), "dataLayerId": .string(row.dataLayerId), "layerKey": .string(row.layerKey),
                            "properties": row.propertiesJson.flatMap { JSONValue.parse($0) } ?? .null]),
            "unsentInserts": .array(unsentInserts.sorted().map { .string($0) }),
            "links": .array(linkArgs),
        ])
        return try await engine.callJSON("queue.waitsForParent", args).boolValue ?? false
    }

    func isOwnedBy(_ row: QueueRecord, userId: String) async throws -> Bool {
        var r: JSONObject = [:]
        if let owner = row.ownerUserId { r["ownerUserId"] = .string(owner) }
        let args: JSONValue = .object(["row": .object(r), "currentUserId": .string(userId)])
        return try await engine.callJSON("queue.isOwnedBy", args).boolValue ?? false
    }
}

extension FieldEngineDrain {
    func isClaimable(file: BlobRecord, status: String, nowMs: Double, ignoreBackoff: Bool) async throws -> Bool {
        var row: JSONObject = [
            "dataLayerId": .string(file.dataLayerId), "layerKey": .string(file.layerKey), "globalId": .string(file.globalId),
            "queuedAt": .string(file.capturedAt), "syncStatus": .string(status), "retryCount": .number(Double(file.retryCount)),
        ]
        if let at = file.lastAttemptAt { row["lastAttemptAt"] = .string(at) }
        let args: JSONValue = .object(["row": .object(row), "nowMs": .number(nowMs), "options": .object(["ignoreBackoff": .bool(ignoreBackoff)])])
        return try await engine.callJSON("queue.isClaimable", args).boolValue ?? false
    }

    func isOwnEditEcho(geometry: JSONValue?, properties: JSONValue, current: JSONValue) async throws -> Bool {
        let edit: JSONValue = .object(["op": .string("update"), "geometry": geometry ?? .null, "properties": properties])
        return try await engine.callJSON("sync.isOwnEditEcho", .object(["edit": edit, "current": current])).boolValue ?? false
    }
}

struct SyncResult: Equatable {
    var processed = 0
    var synced = 0
    var failed = 0
    var rejected = 0
    /// Rows still waiting or failed (not counting the refused ones, which need a person).
    var remaining = 0

    mutating func add(_ o: SyncResult) {
        processed += o.processed
        synced += o.synced
        failed += o.failed
        rejected += o.rejected
        remaining += o.remaining
    }
}

/// Sends one collection's queued rows to the portal. Mirrors Android's `QueueDrain`, which mirrors the web's
/// `syncQueue`, step for step:
///
/// - the engine picks at most one row per feature (the oldest, and only when claimable; the retry backoff and the
///   stale-claim reclaim are inside that call);
/// - the claim is a conditional UPDATE, so two drains cannot send the same row;
/// - from the claim on the row is marked as possibly on the server, and a marked insert is looked up on the
///   server before it is sent again;
/// - the engine decides, from the status, whether a refusal is final;
/// - a network failure (no answer at all) puts the row back without counting an attempt;
/// - only the signed-in account's rows for this portal go, and the drain stops at the next row if the session moved
///   to another account;
/// - anything unexpected parks that one row as failed and the drain moves on.
///
/// Inserts, updates and deletes are sent. A row of another kind is left as it is, not claimed.
final class QueueDrain {
    private let db: FieldDatabase
    private let engine: DrainEngine
    private let api: FeatureWriteAPI
    private let sessionMatches: (AccountScope) async -> Bool
    private let now: () -> Date
    private let blobs: BlobStore?
    /// Called each time the drain gets somewhere (a file stored, a row finished), so a watchdog can tell slow from stuck.
    var onProgress: (() -> Void)?

    init(db: FieldDatabase, engine: DrainEngine, api: FeatureWriteAPI, blobs: BlobStore? = nil, now: @escaping () -> Date = Date.init,
         sessionMatches: @escaping (AccountScope) async -> Bool = { _ in true }) {
        self.blobs = blobs
        self.db = db
        self.engine = engine
        self.api = api
        self.now = now
        self.sessionMatches = sessionMatches
    }

    func drain(collectionId: String, scope: AccountScope, manual: Bool) async throws -> SyncResult {
        var result = SyncResult()
        var mine: [QueueRecord] = []
        for row in try await db.queuedRows(collectionId: collectionId) where row.portal == scope.portal {
            if try await engine.isOwnedBy(row, userId: scope.userId) { mine.append(row) }
        }
        let sendable = mine.filter { ["insert", "update", "delete"].contains($0.op) }
        let heads = try await engine.chainHeads(rows: sendable, nowMs: now().timeIntervalSince1970 * 1000, ignoreBackoff: manual)
        let byId = Dictionary(uniqueKeysWithValues: sendable.map { ($0.id, $0) })

        // A related record waits for its parent: the portal refuses a child whose parent is not there. Its parent is
        // either still in this queue (unsent, failed or refused) or already on the portal.
        let links = RelatedLinks.decode(try await db.form(id: RelatedLinks.key(collectionId))) ?? []
        var unsentInserts = Set(sendable.filter { $0.op == "insert" }.map { RelatedLinks.normalizeKey($0.globalId) })

        for id in heads {
            guard let record = byId[id] else { continue }
            if await !sessionMatches(scope) { break }
            try Task.checkCancellation()
            if try await engine.waitsForParent(record, unsentInserts: unsentInserts, links: links) { continue }
            let attemptAt = Self.stamp(now())
            guard try await db.claimQueueRow(collectionId: collectionId, id: record.id, expectedStatus: record.syncStatus,
                                             expectedAttemptAt: record.lastAttemptAt, attemptAt: attemptAt) else { continue }
            result.processed += 1
            let replayed = await replay(record, scope: scope)
            onProgress?()
            switch replayed {
            case .done(let sent, let photoIds, let head):
                // The cached copy goes in before the queue row goes out: the map reads the queue and the cache
                // separately, so a read between the two steps must find the feature in one of them.
                if record.op == "insert", await ownsCache(record, scope) { await cacheInserted(record, sent: sent, scope: scope) }
                try await db.deleteQueueRow(collectionId: collectionId, id: record.id)
                if record.op == "insert" { unsentInserts.remove(RelatedLinks.normalizeKey(record.globalId)) }
                if record.op == "insert" {
                    // Only the files this insert sent: they are on the server with the feature now.
                    await landed(photoIds, of: record)
                } else if record.op == "delete" {
                    // Gone on the portal: gone from the map and the details sheet now, not at the next pull.
                    if await ownsCache(record, scope) {
                        try? await db.deleteFeature(collectionId: record.collectionId, dataLayerId: record.dataLayerId,
                                                    layerKey: record.layerKey, globalId: record.globalId)
                    }
                } else {
                    // The photos this update sent are on the server with the feature now.
                    await landed(photoIds, of: record)
                    // Later edits of the feature were read against the old version: move them onto the one this wrote, so
                    // they do not conflict with this device's own write.
                    let ownsIt = await ownsCache(record, scope)
                    let fresh = ownsIt ? await cacheUpdated(record, sent: sent) : nil
                    if let landed = head ?? fresh { try? await db.rebaseQueuedRows(after: record, head: landed) }
                }
                result.synced += 1
            case .unreachable(let reason):
                var back = record
                back.syncStatus = record.syncStatus == "failed" ? "failed" : "pending"
                back.mayHaveReachedServer = true
                back.failureJson = reason.jsonString
                try await db.saveQueueRow(back)
                result.failed += 1
            case .refused(let reason, let terminal, let current):
                var parked = record
                parked.conflictCurrentJson = current
                parked.syncStatus = terminal ? "rejected" : "failed"
                parked.mayHaveReachedServer = true
                parked.failureJson = reason.jsonString
                parked.retryCount = (record.retryCount ?? 0) + 1
                parked.lastAttemptAt = Self.stamp(now())
                try await db.saveQueueRow(parked)
                if terminal { result.rejected += 1 } else { result.failed += 1 }
            case .cancelled:
                // The request may have reached the server: the row stays 'syncing' on purpose. A later edit cannot fold
                // into it, and the engine hands it to the next drain once the claim is stale.
                throw CancellationError()
            }
        }

        // Files of entries no unsent write names any more: deleted when they are done with, otherwise set aside for a person.
        await sweepEntryFiles(collectionId: collectionId, scope: scope)
        let after = try await db.queuedRows(collectionId: collectionId).filter { $0.portal == scope.portal && $0.ownerUserId == scope.userId }
        // The layer's own photos go once their feature is on the server (never while its insert is still queued).
        // The photos a form captured, for records that are on the portal now (the record went first).
        let formPhotos = try await Self.unreadable { try await self.drainFormPhotos(collectionId: collectionId, scope: scope, waiting: after, manual: manual) }
        result.failed += formPhotos.failed
        let attachments = try await Self.unreadable { try await self.drainAttachments(collectionId: collectionId, scope: scope, waiting: after, manual: manual) }
        result.failed += attachments.failed
        let deletes = try await drainAttachmentDeletes(collectionId: collectionId, scope: scope, manual: manual)
        result.failed += deletes.failed
        result.remaining = after.filter { $0.syncStatus != "rejected" }.count + formPhotos.remaining + attachments.remaining + deletes.remaining
        result.rejected = after.filter { $0.syncStatus == "rejected" }.count + formPhotos.rejected
        return result
    }

    /// A pass over the files that cannot read them counts as one failure and sends nothing: the rows already handled
    /// stay as they were saved, and nothing is deleted. Only a cancellation goes on up.
    private static func unreadable(_ pass: () async throws -> AttachmentPass) async throws -> AttachmentPass {
        do { return try await pass() } catch is CancellationError { throw CancellationError() } catch {
            var failed = AttachmentPass()
            failed.failed = 1
            return failed
        }
    }

    private enum Replay {
        /// `head` is the `_observation_id` the PATCH wrote, for the rows queued on top of it.
        case done(sent: JSONValue?, photoIds: [String] = [], head: String? = nil)
        case unreachable(JSONValue)
        /// `current` is the server's copy of a feature somebody else changed first, kept for the person to look at.
        case refused(JSONValue, terminal: Bool, current: String? = nil)
        case cancelled
    }

    private func replay(_ r: QueueRecord, scope: AccountScope) async -> Replay {
        let geometry = r.geometryJson.flatMap { JSONValue.parse($0) }
        let properties = r.propertiesJson.flatMap { JSONValue.parse($0) } ?? .object([:])
        do {
            if r.op == "update" { return try await replayUpdate(r, geometry: geometry, properties: properties, scope: scope) }
            if r.op == "delete" { return try await replayDelete(r) }
            // An earlier attempt may have created it with only the answer lost: look before sending again.
            // The files that attempt took with it are on the server with the feature, so they go now.
            if r.mayHaveReachedServer, try await insertLanded(r) { return .done(sent: properties, photoIds: try await insertSentFiles(r, scope: scope).map(\.id)) }
            // Where the portal takes photos after the record, the record goes first and its photos follow
            // (`drainFormPhotos`): a slow photo must not keep the record off the portal. Otherwise the form's photos go
            // up first, and their descriptors become the question's answer.
            var uploaded: (answers: JSONObject, ofEntries: [String: JSONValue], ids: [String]) = ([:], [:], [])
            if await !recordFirst(r) { uploaded = try await uploadFormFiles(r, scope: scope) }
            var sent = properties
            if case .object(let o) = properties {
                // Each file an entry's answer names by a placeholder becomes its descriptor. A file still missing stops the
                // write, which fails where the person can see it, rather than going out without the photo.
                var withAnswers = o
                for (question, answer) in uploaded.answers { withAnswers[question] = answer }
                sent = .object(try Self.resolved(PendingFiles.resolveAll(withAnswers, uploaded.ofEntries)))
            }
            try await api.insertFeature(dataLayerId: r.dataLayerId, layerKey: r.layerKey, collectionId: r.collectionId,
                                        globalId: r.globalId, geometry: geometry, properties: sent)
            return .done(sent: sent, photoIds: uploaded.ids)
        } catch let e as PortalError {
            if case .conflict(_, let code) = e, code == "feature-conflict", r.op == "update" {
                return await updateConflict(r, e, geometry: geometry, properties: properties)
            }
            return await refused(e, op: r.op)
        } catch is CancellationError {
            return .cancelled
        } catch let e as URLError {
            if e.code == .cancelled && Task.isCancelled { return .cancelled }
            return .unreachable(Self.message("sync.networkUnavailableDetail", ["error": e.localizedDescription]))
        } catch {
            if Task.isCancelled { return .cancelled }
            return .refused(Self.message("sync.unexpected", ["error": error.localizedDescription]), terminal: false)
        }
    }

    /// A dry run first, so a conflict or a schema refusal parks the row without writing anything, then the PATCH.
    /// Photos added to the form's photo questions in the edit go up first; each question's answer is what the record
    /// already holds plus the new ones.
    private func replayUpdate(_ r: QueueRecord, geometry: JSONValue?, properties sentByEdit: JSONValue, scope: AccountScope) async throws -> Replay {
        var properties = sentByEdit
        let uploaded = try await uploadFormFiles(r, scope: scope)
        // Each file an entry's answer names by a placeholder becomes its descriptor (a file the person took off stays off);
        // the other questions' answers join what the record already has.
        var o = PendingFiles.resolveAll(sentByEdit.objectValue ?? [:], uploaded.ofEntries)
        if !uploaded.answers.isEmpty {
            let cached = try await cachedProperties(r)
            for (question, added) in uploaded.answers { o[question] = Self.mergeDescriptors(existing: o[question] ?? cached[question], added: added) }
        }
        properties = .object(try Self.resolved(o))
        _ = try await api.patchFeature(dataLayerId: r.dataLayerId, layerKey: r.layerKey, collectionId: r.collectionId, globalId: r.globalId,
                                       properties: properties, geometry: geometry, baseObservationId: r.baseObservationId, checkOnly: true)
        let written = try await api.patchFeature(dataLayerId: r.dataLayerId, layerKey: r.layerKey, collectionId: r.collectionId, globalId: r.globalId,
                                                 properties: properties, geometry: geometry, baseObservationId: r.baseObservationId, checkOnly: false)
        return .done(sent: properties, photoIds: uploaded.ids,
                     head: Self.headOf(written.flatMap { String(data: $0, encoding: .utf8) }.flatMap { JSONValue.parse($0) }))
    }

    /// What the cached copy of the feature holds for each property, for the photos a question already has.
    /// A copy that is not there holds nothing; one that cannot be read throws, so a patch never replaces photos it could not see.
    private func cachedProperties(_ r: QueueRecord) async throws -> JSONObject {
        guard let row = try await db.feature(collectionId: r.collectionId, dataLayerId: r.dataLayerId, layerKey: r.layerKey, globalId: r.globalId),
              let props = JSONValue.parse(row.featureJson)?["properties"]?.objectValue else { return [:] }
        return props
    }

    /// A photo question's new answer: the descriptors the record holds come first and are kept as they are; a new one
    /// whose `key` is already among them is left out (Android `PhotoDescriptors.merge`). `existing` may also be that
    /// list as JSON text.
    static func mergeDescriptors(existing: JSONValue?, added: JSONValue) -> JSONValue {
        var old: [JSONValue] = []
        if case .array(let list)? = existing {
            old = list
        } else if let text = existing?.stringValue, case .array(let list)? = JSONValue.parse(text) {
            old = list
        }
        let have = Set(old.compactMap { $0["key"]?.stringValue })
        var fresh: [JSONValue] = []
        if case .array(let list) = added {
            fresh = list.filter { el in
                guard let key = el["key"]?.stringValue else { return true }
                return !have.contains(key)
            }
        }
        return .array(old + fresh)
    }

    /// The `_observation_id` a PATCH response (or a conflict's current copy) names, if any.
    static func headOf(_ feature: JSONValue?) -> String? {
        guard let id = feature?["properties"]?["_observation_id"]?.stringValue, !id.isEmpty else { return nil }
        return id
    }

    /// The server's copy of the feature, a GeoJSON Feature, or nil when it cannot be read now.
    private func currentFeature(_ r: QueueRecord) async -> JSONValue? {
        guard let data = try? await api.featuresByEntity(dataLayerId: r.dataLayerId, layerKey: r.layerKey, collectionId: r.collectionId, globalId: r.globalId),
              let text = String(data: data, encoding: .utf8), case .array(let list)? = JSONValue.parse(text)?["features"] else { return nil }
        return list.first
    }

    /// What to keep as the server's version of a row still in conflict: what was just read, `null` when the portal answered
    /// with no feature, else what was kept before.
    static func parkedCurrent(live: String?, gone: Bool, previous: String?) -> String? {
        if let live { return live }
        return gone ? "null" : previous
    }

    /// True when the portal answered and holds no such feature (as opposed to not answering).
    private func featureIsGone(_ r: QueueRecord) async -> Bool {
        guard let data = try? await api.featuresByEntity(dataLayerId: r.dataLayerId, layerKey: r.layerKey, collectionId: r.collectionId, globalId: r.globalId),
              let text = String(data: data, encoding: .utf8), case .array(let list)? = JSONValue.parse(text)?["features"] else { return false }
        return list.isEmpty
    }

    /// A 409 on an update. When the server already holds what this device queued, the PATCH landed earlier and only its
    /// answer was lost (a timeout in poor coverage): the row is done. Otherwise somebody else's edit landed first; the
    /// row is parked with their version kept beside it, for a person to look at.
    private func updateConflict(_ r: QueueRecord, _ e: PortalError, geometry: JSONValue?, properties: JSONValue) async -> Replay {
        let current = await currentFeature(r)
        // A feature the portal answers for but no longer holds was deleted by somebody else: kept as `null`, so the Outbox says so.
        var currentText = current?.jsonString
        if current == nil, await featureIsGone(r) { currentText = "null" }
        if let current, (try? await engine.isOwnEditEcho(geometry: geometry, properties: properties, current: current)) == true {
            return .done(sent: properties, head: Self.headOf(current))
        }
        if case .refused(let reason, let terminal, _) = await refused(e, op: r.op) {
            return .refused(reason, terminal: terminal, current: currentText)
        }
        return .refused(Self.message("sync.serverRefused", ["serverMessage": e.message]), terminal: true, current: currentText)
    }

    private func replayDelete(_ r: QueueRecord) async throws -> Replay {
        // A feature with related tables is only deleted on this phone after the details sheet warned that its related
        // records go with it, so the confirmation is sent with the delete (the portal answers 409 without it).
        let links = RelatedLinks.decode(try? await db.form(id: RelatedLinks.key(r.collectionId))) ?? []
        let cascade = !RelatedLinks.cascadesFrom(links, dataLayerId: r.dataLayerId, layerKey: r.layerKey).isEmpty
        try await api.deleteFeature(dataLayerId: r.dataLayerId, layerKey: r.layerKey, collectionId: r.collectionId, globalId: r.globalId,
                                    baseObservationId: r.baseObservationId, checkOnly: true, deleteRelated: false)
        try await api.deleteFeature(dataLayerId: r.dataLayerId, layerKey: r.layerKey, collectionId: r.collectionId, globalId: r.globalId,
                                    baseObservationId: r.baseObservationId, checkOnly: false, deleteRelated: cascade)
        return .done(sent: nil)
    }

    /// Fold what an update changed into the cached copy, so the map and the details show it before the next pull. The
    /// copy's `_observation_id` is now behind the server's, so the next pull replaces it; until then a second edit of
    /// the same feature is checked against the server's own state, not a stale base. Best effort.
    @discardableResult
    private func cacheUpdated(_ r: QueueRecord, sent: JSONValue?) async -> String? {
        guard let row = try? await db.feature(collectionId: r.collectionId, dataLayerId: r.dataLayerId, layerKey: r.layerKey, globalId: r.globalId),
              case .object(var feature)? = JSONValue.parse(row.featureJson) else { return nil }
        // The server's own copy is best: it carries the new `_observation_id` and `_edited_*`.
        if let data = try? await api.featuresByEntity(dataLayerId: r.dataLayerId, layerKey: r.layerKey, collectionId: r.collectionId, globalId: r.globalId),
           let text = String(data: data, encoding: .utf8), case .array(let list)? = JSONValue.parse(text)?["features"],
           case .object(var fresh)? = list.first {
            if fresh["id"] == nil { fresh["id"] = .string(r.globalId) }
            var next = row
            next.featureJson = JSONValue.object(fresh).jsonString
            next.cachedAt = Self.stamp(now())
            try? await db.insertFeatures([next])
            return fresh["properties"]?["_observation_id"]?.stringValue
        }
        var props = feature["properties"]?.objectValue ?? [:]
        if case .object(let changed)? = sent { for (k, v) in changed { props[k] = v } }
        feature["properties"] = .object(props)
        if let g = r.geometryJson.flatMap({ JSONValue.parse($0) }) { feature["geometry"] = g }
        var next = row
        next.featureJson = JSONValue.object(feature).jsonString
        next.cachedAt = Self.stamp(now())
        try? await db.insertFeatures([next])
        return nil
    }

    // MARK: a form's files

    /// A file taken for an entry of a repeating group: its key is the answer path it was taken at (`visits[1].photo`), which
    /// only says where it was captured. A question's own file has the question id.
    static func isEntryFile(_ f: BlobRecord) -> Bool { (f.fieldKey ?? "").contains("[") }

    /// The ids of the files this write's answer names with a placeholder.
    private func namedBy(_ r: QueueRecord) -> Set<String> {
        r.propertiesJson.flatMap { JSONValue.parse($0) }.map { PendingFiles.all($0) } ?? []
    }

    /// `properties` as they may leave the phone: no placeholder may remain. A write that still names a missing file is
    /// neither sent without the photo nor silently trimmed: it fails with a plain reason, where the person sees it.
    static func resolved(_ properties: JSONObject) throws -> JSONObject {
        if PendingFiles.hasAny(.object(properties)) { throw MissingFileError() }
        return properties
    }

    /// The files held for this feature that this write may send: a question's files, released by Submit, and the files its
    /// answer names with a placeholder. A file of an entry goes with the writes that name it and with no other.
    /// A list that cannot be read throws: it is not an empty list, and the write must not go without its files.
    private func formFiles(_ r: QueueRecord, scope: AccountScope) async throws -> [BlobRecord] {
        let named = namedBy(r)
        return try await db.blobs(collectionId: r.collectionId, dataLayerId: r.dataLayerId, layerKey: r.layerKey, globalId: r.globalId)
            .filter { f in
                guard f.fieldKey != nil, f.ownerUserId == scope.userId, f.portal == scope.portal, f.state != BlobStates.held,
                      f.state != BlobStates.removed, !BlobStates.isStranded(state: f.state, failureJson: f.failureJson) else { return false }
                return Self.isEntryFile(f) ? named.contains(f.id) : true
            }
    }

    /// A write that has landed: in one step put each uploaded entry file's descriptor in place of its placeholder in the
    /// record's other unsent writes, and drop the file's row. Then the files themselves go.
    private func landed(_ ids: [String], of r: QueueRecord) async {
        if ids.isEmpty { return }
        // The files of entries go only once the later writes of the record carry their descriptors: when that step fails
        // (a full disk, say) they stay, still named by those writes, and the next pass places them without a second upload.
        // Read the rows first, as Android does: a file whose row cannot be read is never taken for a plain one.
        var entryIds = Set<String>()
        for id in ids {
            do { if let file = try await db.blob(id: id), Self.isEntryFile(file) { entryIds.insert(id) } } catch { return }
        }
        var placed = true
        do { try await db.entryFilesLanded(of: r, ids: ids) } catch { placed = false }
        for id in ids {
            if !placed && entryIds.contains(id) { continue }
            await blobs?.delete(id)
        }
    }

    /// The sweep: files of entries that no unsent write of the record names. One the person removed goes. One the live record
    /// shows (its descriptor's key) goes too: the write that named it landed. Any other is set aside, marked as having no place,
    /// for a person to keep a copy of or discard: the only place a file is ever stranded. A file still held by an edit on
    /// screen, or being uploaded, is never touched, and a record the portal cannot be asked about now is left alone.
    func sweepEntryFiles(collectionId: String, scope: AccountScope) async {
        // A queue or file list that cannot be read is not an empty one: nothing names no file only when the queue was read.
        guard let files = try? await db.blobs(collectionId: collectionId), let queued = try? await db.queuedRows(collectionId: collectionId) else { return }
        let all = files.filter { Self.isEntryFile($0) && scope.ownsBlob($0) }
        var byFeature: [String: [BlobRecord]] = [:]
        for b in all { byFeature["\(b.dataLayerId)|\(b.layerKey)|\(b.globalId)", default: []].append(b) }
        for (_, files) in byFeature {
            guard let first = files.first else { continue }
            let named = queued.filter { $0.dataLayerId == first.dataLayerId && $0.layerKey == first.layerKey && $0.globalId == first.globalId }
                .reduce(into: Set<String>()) { $0.formUnion(namedBy($1)) }
            var live: String?
            var asked = false
            for b in files {
                if named.contains(b.id) || b.state == BlobStates.held || b.state == BlobStates.uploading { continue }
                if b.state == BlobStates.removed { await blobs?.delete(b.id); continue }
                if BlobStates.isStranded(state: b.state, failureJson: b.failureJson) { continue }
                let reason = Self.message(BlobStates.entryGone, ["error": "No write on this phone names this file any more."]).jsonString
                guard let key = b.storageKey else {
                    try? await db.settleBlob(id: b.id, state: BlobStates.failed, retryCount: b.retryCount, failureJson: reason, attemptAt: Self.stamp(now()))
                    continue
                }
                // It went up, but only the portal can say whether the write that named it landed.
                if !asked {
                    asked = true
                    if let data = try? await api.featuresByEntity(dataLayerId: b.dataLayerId, layerKey: b.layerKey, collectionId: b.collectionId, globalId: b.globalId) {
                        live = String(data: data, encoding: .utf8)
                    }
                }
                guard let live else { continue }
                if live.contains("\"\(key)\"") { await blobs?.delete(b.id) }
                else { try? await db.settleBlob(id: b.id, state: BlobStates.failed, retryCount: b.retryCount, failureJson: reason, attemptAt: Self.stamp(now())) }
            }
        }
    }

    private func insertSentFiles(_ r: QueueRecord, scope: AccountScope) async throws -> [BlobRecord] {
        try await formFiles(r, scope: scope).filter { $0.state == BlobStates.insertSent }
    }

    /// Put each file in object storage and answer each question with the list of what was stored, as the web does:
    /// `{name, mimeType, sizeBytes, url, key}`. A failure leaves the files and any storage keys already recorded, so
    /// a retry sends only what is missing; it surfaces as the insert's own failure.
    private func uploadFormFiles(_ r: QueueRecord, scope: AccountScope) async throws -> (answers: JSONObject, ofEntries: [String: JSONValue], ids: [String]) {
        let files = try await formFiles(r, scope: scope)
        if files.isEmpty { return ([:], [:], []) }
        // Marked before anything goes out, so an insert whose answer is lost can name exactly its files.
        for f in files where f.state != BlobStates.insertSent { try await db.setBlobState(id: f.id, state: BlobStates.insertSent) }
        var byQuestion: [String: [JSONValue]] = [:]
        var order: [String] = []
        var ofEntries: [String: JSONValue] = [:]
        for f in files {
            // The stored key is written to the file's row before anything is sent, so a kill cannot cause a second upload.
            let stored = try await storeBytes(f)
            guard let question = f.fieldKey else { continue }
            var fields: [String: JSONValue] = [
                "name": .string(f.fileName), "mimeType": .string(f.mimeType), "sizeBytes": .number(Double(f.sizeBytes)),
                "url": .string(stored.url), "key": .string(stored.key),
            ]
            if let seconds = await VideoFacts.durationSec(mimeType: f.mimeType, file: blobs?.url(f.id)) { fields["durationSec"] = .number(Double(seconds)) }
            let descriptor: JSONValue = .object(fields)
            // A file of an entry is named by a placeholder in the answer; the others by their question.
            if Self.isEntryFile(f) { ofEntries[f.id] = descriptor; continue }
            if byQuestion[question] == nil { order.append(question) }
            byQuestion[question, default: []].append(descriptor)
        }
        var answers: JSONObject = [:]
        for q in order { answers[q] = .array(byQuestion[q] ?? []) }
        return (answers, ofEntries, files.map(\.id))
    }

    /// The server deletes an upload nothing has claimed after 48 hours; the web reuses a key for a day. Mirrors
    /// `QUEUED_UPLOAD_REUSE_MS` in apps/portal-web/src/lib/form-attachment-upload.ts: change both together.
    static let storageReuse: TimeInterval = 24 * 60 * 60

    private func storeBytes(_ f: BlobRecord) async throws -> (key: String, url: String) {
        if let key = f.storageKey, let url = f.storageUrl, let at = f.storedAt.flatMap({ Self.parse($0) }),
           now().timeIntervalSince(at) >= 0, now().timeIntervalSince(at) < Self.storageReuse {
            return (key, url)
        }
        // The size comes from the folder and the file is sent from disk, so a video is never held in memory.
        guard let blobs, let length = blobs.size(f.id) else {
            throw PortalError.validation(status: 422, message: String(format: String(localized: "msg_file_gone"), f.fileName))
        }
        let presign = try await api.presignUpload(contentType: f.mimeType, sizeBytes: length)
        if let cap = presign.maxBytes, length > cap {
            throw PortalError.validation(status: 422, message: "The file \(f.fileName) is \(length) bytes; this portal accepts at most \(cap).")
        }
        try await api.putPresignedFile(uploadUrl: presign.uploadUrl, file: blobs.url(f.id), contentType: f.mimeType)
        try await db.setBlobStorage(id: f.id, key: presign.key, url: presign.publicUrl, at: Self.stamp(now()))
        onProgress?()
        return (presign.key, presign.publicUrl)
    }

    static func parse(_ stamp: String) -> Date? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.date(from: stamp) ?? ISO8601DateFormatter().date(from: stamp)
    }

    private func refused(_ e: PortalError, op: String) async -> Replay {
        if case .conflict = e { return .refused(Self.message("sync.serverRefused", ["serverMessage": e.message]), terminal: true) }
        var code: String?
        if case .auth(_, _, let c) = e { code = c }
        let verdict = (try? await engine.outcome(status: e.status, op: op, code: code)) ?? "retry"
        switch verdict {
        case "done": return .done(sent: nil)
        case "rejected": return .refused(Self.message("sync.serverRefused", ["serverMessage": e.message]), terminal: true)
        default:
            return .refused(Self.message("sync.serverRefusedWithStatus", ["serverMessage": e.message, "status": String(e.status)]), terminal: false)
        }
    }

    /// Whether the server already holds the feature this insert creates. A 404 reads as no; anything else propagates
    /// and is handled like a failed send.
    private func insertLanded(_ r: QueueRecord) async throws -> Bool {
        let data: Data
        do {
            data = try await api.featuresByEntity(dataLayerId: r.dataLayerId, layerKey: r.layerKey, collectionId: r.collectionId, globalId: r.globalId)
        } catch PortalError.notFound(_) { return false }
        guard let text = String(data: data, encoding: .utf8), case .array(let features)? = JSONValue.parse(text)?["features"] else { return false }
        return !features.isEmpty
    }

    /// Keep a feature this phone just sent as a cached copy, so it stays on the map the moment its queue row is gone.
    /// The server's own copy is best (it carries `_observation_id`, `_created_by` and `_created_at`); without it the
    /// copy is built from what was sent. A copy a pull already wrote is left alone. Best effort.
    private func cacheInserted(_ r: QueueRecord, sent: JSONValue?, scope: AccountScope) async {
        // A related table's record has no shape: it is cached with a null one, so its parent still lists it.
        let geometry = r.geometryJson.flatMap { JSONValue.parse($0) } ?? .null
        guard (try? await db.feature(collectionId: r.collectionId, dataLayerId: r.dataLayerId, layerKey: r.layerKey, globalId: r.globalId)) == nil
        else { return }
        var server: JSONValue?
        if let data = try? await api.featuresByEntity(dataLayerId: r.dataLayerId, layerKey: r.layerKey, collectionId: r.collectionId, globalId: r.globalId),
           let text = String(data: data, encoding: .utf8), case .array(let list)? = JSONValue.parse(text)?["features"] {
            server = list.first
        }
        let props = sent ?? r.propertiesJson.flatMap { JSONValue.parse($0) } ?? .object([:])
        let feature = Self.cachedCopy(globalId: r.globalId, geometry: geometry, sent: props, server: server, userId: scope.userId, now: now())
        let stamp = Self.stamp(now())
        try? await db.insertFeatures([FeatureRecord(collectionId: r.collectionId, dataLayerId: r.dataLayerId, layerKey: r.layerKey,
                                                    globalId: r.globalId, featureJson: feature.jsonString, cachedAt: stamp)])
    }

    /// The cached features of a collection are the account's own only when it downloaded the collection. Another account's
    /// copy on the same phone is left as it is: what this account sent must not appear in it, or leave it.
    private func ownsCache(_ r: QueueRecord, _ scope: AccountScope) async -> Bool {
        // No row at all means no copy of anyone's to disturb.
        guard let row = try? await db.collection(id: r.collectionId) else { return true }
        return scope.ownsCollection(row)
    }

    /// The cached copy of a sent feature: the server's, or one built from what was sent.
    static func cachedCopy(globalId: String, geometry: JSONValue, sent: JSONValue, server: JSONValue?, userId: String, now: Date) -> JSONValue {
        var base: JSONObject
        if case .object(let o)? = server {
            base = o
        } else {
            var props: JSONObject = [:]
            if case .object(let p) = sent { props = p }
            props["_created_by"] = .string(userId)
            props["_created_at"] = .string(stamp(now))
            base = ["type": .string("Feature"), "id": .string(globalId), "geometry": geometry, "properties": .object(props)]
        }
        var props: JSONObject = [:]
        if case .object(let p)? = base["properties"] { props = p }
        if (props["_global_id"]?.stringValue ?? "").isEmpty { props["_global_id"] = .string(globalId) }
        base["properties"] = .object(props)
        return .object(base)
    }

    static func message(_ code: String, _ params: [String: String]) -> JSONValue {
        .object(["code": .string(code), "params": .object(params.mapValues { .string($0) })])
    }

    static func stamp(_ date: Date) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.string(from: date)
    }
}

// MARK: a form's photos, after its record

extension QueueDrain {
    /// Whether the record `r` creates may go out without its photos, which then follow. A portal that adds photos to a
    /// person's own record whatever the collection allows (`photosAfterRecord`) always takes them. An older portal takes
    /// them as an edit, which needs: this account may edit the layer and the collection has no own-edit window (a window
    /// refuses the edit of the person's own record). Either way, no photo answer may be a required field of the layer (the
    /// portal refuses a record without it). A layer whose access this phone never learned keeps the old order.
    func recordFirst(_ r: QueueRecord) async -> Bool {
        // A file in a repeating group's entry goes into that entry, which the record carries: it is sent first.
        // A list of files that cannot be read is not an empty one: the record then keeps the old order (files first), so
        // no placeholder can leave the phone in a record.
        guard let held = try? await db.blobs(collectionId: r.collectionId, dataLayerId: r.dataLayerId, layerKey: r.layerKey, globalId: r.globalId) else { return false }
        if held.contains(where: { Self.isEntryFile($0) }) { return false }
        let owner: AccountScope? = r.ownerUserId.flatMap { u in r.portal.map { AccountScope(userId: u, portal: $0) } }
        guard let access = await CollectionFieldAccess.load(db: db, collectionId: r.collectionId, scope: owner) else { return false }
        if !access.photosAfterRecord {
            if access.hasOwnEditWindow { return false }
            if access.entry(dataLayerId: r.dataLayerId, layerKey: r.layerKey)?.canEdit != true { return false }
        }
        let questions = Set(held.compactMap(\.fieldKey))
        if questions.isEmpty { return true }
        // A layer this phone holds no schema for has no required field it knows of: the portal's answer stands.
        guard let layers = try? await db.layers(collectionId: r.collectionId) else { return false }
        guard let fieldsJson = layers
            .first(where: { $0.dataLayerId == r.dataLayerId && $0.layerKey == r.layerKey })?.fieldsJson,
              case .array(let fields)? = JSONValue.parse(fieldsJson) else { return true }
        let required = Set(fields.compactMap { f -> String? in
            if case .bool(false)? = f["nullable"] { return f["name"]?.stringValue }
            return nil
        })
        return questions.isDisjoint(with: required)
    }

    /// Empty reads of a record before its photos are parked for a person.
    private static let maxEmptyReads = 3

    /// Send the photos a form captured, for records already on the portal. A feature that still has a queued row is left
    /// to that row (its own send takes the photos with it). For each photo: store the bytes (skipped when a key under a day
    /// old is recorded). Then the portal adds the descriptors to the record (`addFormPhotos`), or, on an older portal, the
    /// descriptors are merged into a fresh read and written as an edit. The files go only after the portal answers 2xx.
    /// Each photo has its own retry ladder, so one that fails does not hold back the others. A photo the portal will not
    /// take, or a record it cannot find, is kept and parked for a person, never deleted. Mirrors Android's `FormPhotoFollowUp`.
    func drainFormPhotos(collectionId: String, scope: AccountScope, waiting: [QueueRecord], manual: Bool) async throws -> AttachmentPass {
        var pass = AttachmentPass()
        let mine = try await db.blobs(collectionId: collectionId).filter {
            $0.fieldKey != nil && !Self.isEntryFile($0) && scope.ownsBlob($0) && $0.state != BlobStates.held
        }
        if mine.isEmpty { return pass }
        let queued = Set(waiting.map { "\($0.dataLayerId)|\($0.layerKey)|\($0.globalId)" })
        let access = await CollectionFieldAccess.load(db: db, collectionId: collectionId, scope: scope)
        var byFeature: [String: [BlobRecord]] = [:]
        for b in mine { byFeature["\(b.dataLayerId)|\(b.layerKey)|\(b.globalId)", default: []].append(b) }
        for (key, rows) in byFeature.sorted(by: { $0.key < $1.key }) {
            if await !sessionMatches(scope) { break }
            try Task.checkCancellation()
            if queued.contains(key) { continue }
            guard let first = rows.first else { continue }
            var ready: [(file: BlobRecord, descriptor: JSONValue)] = []
            for original in rows where original.state != BlobStates.rejected {
                var row = original
                // An older build marked the photos an insert took with it; the insert has landed, so they are plain pending ones.
                if row.state == BlobStates.insertSent {
                    try await db.setBlobState(id: row.id, state: BlobStates.pending)
                    row.state = BlobStates.pending
                }
                guard let status = BlobStates.engineStatus(row.state),
                      try await engine.isClaimable(file: row, status: status, nowMs: now().timeIntervalSince1970 * 1000, ignoreBackoff: manual)
                else { continue }
                guard try await db.claimBlob(id: row.id, expectedState: row.state, expectedAttemptAt: row.lastAttemptAt, attemptAt: Self.stamp(now())) else { continue }
                do {
                    let stored = try await storeBytes(row)
                    var fields: [String: JSONValue] = [
                        "name": .string(row.fileName), "mimeType": .string(row.mimeType), "sizeBytes": .number(Double(row.sizeBytes)),
                        "url": .string(stored.url), "key": .string(stored.key),
                    ]
                    if let seconds = await VideoFacts.durationSec(mimeType: row.mimeType, file: blobs?.url(row.id)) { fields["durationSec"] = .number(Double(seconds)) }
                    ready.append((row, .object(fields)))
                } catch let e as PortalError {
                    if try await parkOrRetry(row, e, op: "update") { pass.rejected += 1 } else { pass.failed += 1 }
                } catch is CancellationError {
                    throw CancellationError()
                } catch {
                    try await db.settleBlob(id: row.id, state: row.state == BlobStates.uploading ? BlobStates.pending : row.state,
                                            retryCount: row.retryCount, failureJson: row.failureJson, attemptAt: row.lastAttemptAt)
                    pass.failed += 1
                }
            }
            if ready.isEmpty { continue }
            do {
                let written = try await attachPhotos(first, ready.map { (question: $0.file.fieldKey ?? "", descriptor: $0.descriptor) }, access: access, scope: scope)
                if written {
                    for r in ready { if let blobs { await blobs.delete(r.file.id) } else { try? await db.deleteBlobRow(id: r.file.id) } }
                    pass.uploaded += ready.count
                } else {
                    // Not readable: counted, and after a few tries it waits for a person.
                    for r in ready {
                        let tries = r.file.retryCount + 1
                        let final = tries >= Self.maxEmptyReads
                        try await db.settleBlob(id: r.file.id, state: final ? BlobStates.rejected : BlobStates.failed, retryCount: tries,
                                                failureJson: Self.missingReason.jsonString, attemptAt: Self.stamp(now()))
                        if final { pass.rejected += 1 } else { pass.failed += 1 }
                    }
                }
            } catch let e as PortalError {
                if case .notFound = e {
                    // Never deleted silently: a 404 can also be scoping, not a real delete. The person sees the photos and decides.
                    for r in ready {
                        try await db.settleBlob(id: r.file.id, state: BlobStates.rejected, retryCount: r.file.retryCount + 1,
                                                failureJson: Self.missingReason.jsonString, attemptAt: Self.stamp(now()))
                        pass.rejected += 1
                    }
                } else if case .conflict = e {
                    // Someone changed the record at the same moment: not the photos' fault, back as they were.
                    for r in ready {
                        try await db.settleBlob(id: r.file.id, state: r.file.state == BlobStates.failed ? BlobStates.failed : BlobStates.pending,
                                                retryCount: r.file.retryCount, failureJson: r.file.failureJson, attemptAt: r.file.lastAttemptAt)
                        pass.failed += 1
                    }
                } else {
                    for r in ready { if try await parkOrRetry(r.file, e, op: "update") { pass.rejected += 1 } else { pass.failed += 1 } }
                }
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                // No answer: the bytes are in storage and stay there; the photos go back as they were with no attempt counted.
                for r in ready {
                    try await db.settleBlob(id: r.file.id, state: r.file.state == BlobStates.failed ? BlobStates.failed : BlobStates.pending,
                                            retryCount: r.file.retryCount, failureJson: r.file.failureJson, attemptAt: r.file.lastAttemptAt)
                    pass.failed += 1
                }
            }
        }
        pass.remaining = try await db.blobs(collectionId: collectionId).filter {
            $0.fieldKey != nil && scope.ownsBlob($0) && $0.state != BlobStates.held && $0.state != BlobStates.rejected
                && !queued.contains("\($0.dataLayerId)|\($0.layerKey)|\($0.globalId)")
        }.count
        return pass
    }

    private static var missingReason: JSONValue {
        message("sync.serverRefusedWithStatus", ["serverMessage": "The record is no longer on the portal.", "status": "404"])
    }

    /// Settle a photo after the portal refused it: parked for a person when the engine calls the refusal final, else failed
    /// and tried again later. True when it was parked.
    private func parkOrRetry(_ row: BlobRecord, _ e: PortalError, op: String) async throws -> Bool {
        var code: String?
        if case .auth(_, _, let c) = e { code = c }
        let verdict = (try? await engine.outcome(status: e.status, op: op, code: code)) ?? "retry"
        let reason = Self.message("sync.serverRefusedWithStatus", ["serverMessage": e.message, "status": String(e.status)]).jsonString
        let final = verdict == "rejected"
        try await db.settleBlob(id: row.id, state: final ? BlobStates.rejected : BlobStates.failed, retryCount: row.retryCount + 1,
                                failureJson: reason, attemptAt: Self.stamp(now()))
        return final
    }

    /// Put the uploaded descriptors on the record. Returns false when the portal has no readable copy of it (older portals).
    private func attachPhotos(_ file: BlobRecord, _ uploaded: [(question: String, descriptor: JSONValue)],
                              access: CollectionFieldAccess?, scope: AccountScope) async throws -> Bool {
        var byQuestion: [String: [JSONValue]] = [:]
        for u in uploaded { byQuestion[u.question, default: []].append(u.descriptor) }
        if access?.photosAfterRecord == true {
            var answers: JSONObject = [:]
            for (q, list) in byQuestion { answers[q] = .array(list) }
            _ = try await api.addFormPhotos(dataLayerId: file.dataLayerId, layerKey: file.layerKey, collectionId: file.collectionId,
                                            globalId: file.globalId, answers: .object(answers))
            await refreshCache(file, scope: scope)
            return true
        }
        // An older portal: read the record, add the new descriptors to what it holds (merged by key), write only those
        // questions, guarded by the head just read so a concurrent edit is not overwritten.
        let data = try await api.featuresByEntity(dataLayerId: file.dataLayerId, layerKey: file.layerKey, collectionId: file.collectionId, globalId: file.globalId)
        guard let text = String(data: data, encoding: .utf8), case .array(let list)? = JSONValue.parse(text)?["features"],
              case .object(let feature)? = list.first else { return false }
        let props = feature["properties"]?.objectValue ?? [:]
        let head = props["_observation_id"]?.stringValue
        var answers: JSONObject = [:]
        var anyNew = false
        for (q, added) in byQuestion {
            let existing = Self.descriptorList(props[q])
            let have = Set(existing.compactMap { $0["key"]?.stringValue })
            let fresh = added.filter { d in d["key"]?.stringValue.map { !have.contains($0) } ?? true }
            if !fresh.isEmpty { anyNew = true }
            answers[q] = .array(existing + fresh)
        }
        if anyNew {
            _ = try await api.patchFeature(dataLayerId: file.dataLayerId, layerKey: file.layerKey, collectionId: file.collectionId,
                                           globalId: file.globalId, properties: .object(answers), geometry: nil, baseObservationId: head, checkOnly: false)
            await refreshCache(file, scope: scope)
        }
        return true
    }

    /// The descriptors a photo question holds: a list, or a list written as JSON text.
    static func descriptorList(_ value: JSONValue?) -> [JSONValue] {
        switch value {
        case .array(let a)?: return a
        case .string(let s)?:
            if case .array(let a)? = JSONValue.parse(s) { return a }
            return []
        default: return []
        }
    }

    /// The cached copy takes the portal's own, so the details sheet shows the photos and the next edit starts from the new
    /// guard. Best effort: the photos are on the portal either way.
    private func refreshCache(_ file: BlobRecord, scope: AccountScope) async {
        // The cached copy is keyed by collection, not by account: another account's download is left alone.
        if let collection = try? await db.collection(id: file.collectionId), !scope.ownsCollection(collection) { return }
        guard let row = try? await db.feature(collectionId: file.collectionId, dataLayerId: file.dataLayerId, layerKey: file.layerKey, globalId: file.globalId),
              let data = try? await api.featuresByEntity(dataLayerId: file.dataLayerId, layerKey: file.layerKey, collectionId: file.collectionId, globalId: file.globalId),
              let text = String(data: data, encoding: .utf8), case .array(let list)? = JSONValue.parse(text)?["features"],
              case .object(var fresh)? = list.first else { return }
        if fresh["id"] == nil { fresh["id"] = .string(file.globalId) }
        var next = row
        next.featureJson = JSONValue.object(fresh).jsonString
        next.cachedAt = Self.stamp(now())
        try? await db.insertFeatures([next])
    }
}

// MARK: a layer's own photos

extension QueueDrain {
    struct AttachmentPass: Equatable {
        var uploaded = 0
        var failed = 0
        var rejected = 0
        /// Files a later pass can still send: not held for an open form, not parked for a person.
        var remaining = 0
    }

    /// Send the files captured as a layer's attachments (no form question), after their feature is on the server.
    /// For one file: store the bytes (skipped when a storage key under a day old is recorded), then register the stored
    /// object against the feature; the file and its row go only after the portal answers 2xx. Mirrors Android's
    /// `BlobDrain`. A refusal the engine calls final parks the file as rejected; no answer puts it back as it was.
    func drainAttachments(collectionId: String, scope: AccountScope, waiting: [QueueRecord], manual: Bool) async throws -> AttachmentPass {
        var pass = AttachmentPass()
        let mine = try await db.blobs(collectionId: collectionId).filter { $0.fieldKey == nil && scope.ownsBlob($0) }
        if mine.isEmpty { return pass }
        // A feature whose insert has not landed has no place for its files yet.
        let waitingInserts = Set(waiting.filter { $0.op == "insert" }.map { "\($0.dataLayerId)|\($0.layerKey)|\($0.globalId)" })
        for row in mine {
            if await !sessionMatches(scope) { break }
            try Task.checkCancellation()
            if waitingInserts.contains("\(row.dataLayerId)|\(row.layerKey)|\(row.globalId)") { continue }
            // The engine's own rule: the retry ladder, the stale-claim time and "Sync now skips the wait". A held file is
            // never sent.
            guard let status = BlobStates.engineStatus(row.state),
                  try await engine.isClaimable(file: row, status: status, nowMs: now().timeIntervalSince1970 * 1000, ignoreBackoff: manual)
            else { continue }
            // A conditional claim, so two drains cannot both send the same file (and register it twice).
            guard try await db.claimBlob(id: row.id, expectedState: row.state, expectedAttemptAt: row.lastAttemptAt, attemptAt: Self.stamp(now())) else { continue }
            do {
                let stored = try await storeBytes(row)
                try await api.registerAttachment(dataLayerId: row.dataLayerId, layerKey: row.layerKey, globalId: row.globalId,
                                                 fileName: row.fileName, mime: row.mimeType, sizeBytes: row.sizeBytes,
                                                 storageKey: stored.key, storageUrl: stored.url)
                if let blobs { await blobs.delete(row.id) } else { try? await db.deleteBlobRow(id: row.id) }
                pass.uploaded += 1
            } catch let e as PortalError {
                var code: String?
                if case .auth(_, _, let c) = e { code = c }
                let verdict = (try? await engine.outcome(status: e.status, op: "insert", code: code)) ?? "retry"
                let reason = Self.message("sync.serverRefusedWithStatus", ["serverMessage": e.message, "status": String(e.status)]).jsonString
                if verdict == "rejected" {
                    try await db.settleBlob(id: row.id, state: BlobStates.rejected, retryCount: row.retryCount + 1, failureJson: reason, attemptAt: Self.stamp(now()))
                    pass.rejected += 1
                } else {
                    try await db.settleBlob(id: row.id, state: BlobStates.failed, retryCount: row.retryCount + 1, failureJson: reason, attemptAt: Self.stamp(now()))
                    pass.failed += 1
                }
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                // No answer: not the file's fault, so back to what it was with no attempt counted.
                try await db.settleBlob(id: row.id, state: row.state == BlobStates.uploading ? BlobStates.pending : row.state,
                                        retryCount: row.retryCount, failureJson: row.failureJson, attemptAt: row.lastAttemptAt)
                pass.failed += 1
            }
        }
        pass.remaining = try await db.blobs(collectionId: collectionId).filter {
            $0.fieldKey == nil && scope.ownsBlob($0) && $0.state != BlobStates.held && $0.state != BlobStates.rejected
        }.count
        return pass
    }
}

// MARK: deleting a layer's attachments

extension QueueDrain {
    struct AttachmentDeletePass: Equatable {
        var deleted = 0
        var failed = 0
        var rejected = 0
        /// Deletes a later pass can still send: not parked for a person.
        var remaining = 0
    }

    /// Send the attachment deletes a collection has queued. The same life as a file's upload: the engine's retry ladder
    /// and "Sync now skips the wait", a conditional claim, and `sync.outcome` (as a delete) to classify the answer. 2xx
    /// and 404 are done (the row goes); 403 and 409 are parked for a person with the server's sentence; no answer puts
    /// the row back as it was. No ordering against the feature's own queued edits is needed: the call names one
    /// attachment by id.
    func drainAttachmentDeletes(collectionId: String, scope: AccountScope, manual: Bool) async throws -> AttachmentDeletePass {
        var pass = AttachmentDeletePass()
        let mine = try await db.attachmentDeletes(collectionId: collectionId).filter { scope.ownsAttachmentDelete($0) }
        if mine.isEmpty { return pass }
        for row in mine {
            if await !sessionMatches(scope) { break }
            try Task.checkCancellation()
            guard let status = BlobStates.engineStatus(row.state),
                  try await engine.isClaimable(file: BlobRecord(delete: row), status: status, nowMs: now().timeIntervalSince1970 * 1000, ignoreBackoff: manual)
            else { continue }
            guard try await db.claimAttachmentDelete(id: row.id, expectedState: row.state, expectedAttemptAt: row.lastAttemptAt, attemptAt: Self.stamp(now())) else { continue }
            do {
                try await api.deleteAttachment(dataLayerId: row.dataLayerId, layerKey: row.layerKey, globalId: row.globalId,
                                               attachmentId: row.id, collectionId: row.collectionId)
                try await db.removeAttachmentDelete(id: row.id)
                pass.deleted += 1
            } catch let e as PortalError {
                var code: String?
                if case .auth(_, _, let c) = e { code = c }
                let verdict = (try? await engine.outcome(status: e.status, op: "delete", code: code)) ?? "retry"
                if verdict == "done" {
                    try await db.removeAttachmentDelete(id: row.id)
                    pass.deleted += 1
                    continue
                }
                let reason = Self.message("sync.serverRefusedWithStatus", ["serverMessage": e.message, "status": String(e.status)]).jsonString
                if verdict == "rejected" {
                    try await db.settleAttachmentDelete(id: row.id, state: BlobStates.rejected, retryCount: row.retryCount + 1, failureJson: reason, attemptAt: Self.stamp(now()))
                    pass.rejected += 1
                } else {
                    try await db.settleAttachmentDelete(id: row.id, state: BlobStates.failed, retryCount: row.retryCount + 1, failureJson: reason, attemptAt: Self.stamp(now()))
                    pass.failed += 1
                }
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                // No answer: back to what it was with no attempt counted.
                try await db.settleAttachmentDelete(id: row.id, state: row.state == BlobStates.uploading ? BlobStates.pending : row.state,
                                                    retryCount: row.retryCount, failureJson: row.failureJson, attemptAt: row.lastAttemptAt)
                pass.failed += 1
            }
        }
        pass.remaining = try await db.attachmentDeletes(collectionId: collectionId).filter {
            scope.ownsAttachmentDelete($0) && $0.state != BlobStates.rejected
        }.count
        return pass
    }
}

extension BlobRecord {
    /// A queued delete as the shape the engine's `queue.isClaimable` reads (it only looks at the ladder fields).
    init(delete d: AttachmentDeleteRecord) {
        self.init(id: d.id, collectionId: d.collectionId, dataLayerId: d.dataLayerId, layerKey: d.layerKey, globalId: d.globalId,
                  fieldKey: nil, fileName: d.fileName, mimeType: d.mimeType, sizeBytes: 0, capturedAt: d.queuedAt,
                  ownerUserId: d.ownerUserId, portal: d.portal, state: d.state, retryCount: d.retryCount, lastAttemptAt: d.lastAttemptAt,
                  storageKey: nil, storageUrl: nil, failureJson: d.failureJson, storedAt: nil)
    }
}

// MARK: Re-applying a conflict (Android `ConflictReapplier`)

extension QueueDrain {
    /// Looks at the live feature and plans the write, for the person to confirm. Planned from the version parked at
    /// conflict time when the portal cannot be reached.
    func reapplyPlan(for row: QueueRecord) async -> ConflictReapplyPlan {
        let live: ConflictLiveHead
        do {
            let data = try await api.featuresByEntity(dataLayerId: row.dataLayerId, layerKey: row.layerKey, collectionId: row.collectionId, globalId: row.globalId)
            if let text = String(data: data, encoding: .utf8), case .array(let list)? = JSONValue.parse(text)?["features"] {
                live = list.first.map { ConflictReapply.liveHead(currentJson: $0.jsonString) } ?? ConflictLiveHead(exists: false)
            } else {
                live = ConflictReapply.liveHead(currentJson: row.conflictCurrentJson)
            }
        } catch let e as PortalError {
            if case .notFound = e { live = ConflictLiveHead(exists: false) } else { live = ConflictReapply.liveHead(currentJson: row.conflictCurrentJson) }
        } catch {
            live = ConflictReapply.liveHead(currentJson: row.conflictCurrentJson)
        }
        return ConflictReapply.plan(row, live: live)
    }

    /// Sends a confirmed plan. A new conflict parks the row again with the fresher server version. Anything else that
    /// goes wrong is thrown and the row stays as it was.
    func reapply(_ row: QueueRecord, plan: ConflictReapplyPlan, scope: AccountScope) async throws -> ReapplyOutcome {
        var photoIds: [String] = []
        do {
            switch plan {
            case .noop:
                break
            case .unavailable(let reason):
                throw PortalError.server(status: 0, message: "Cannot re-apply: \(reason)")
            case .patch(let featureId, var properties, let geometry, let base):
                // The photos the person added go up now, and join the answers the live feature already has.
                if row.op == "update" {
                    let uploaded = try await uploadFormFiles(row, scope: scope)
                    photoIds = uploaded.ids
                    if !uploaded.answers.isEmpty || !uploaded.ofEntries.isEmpty {
                        // A file an entry's answer names by a placeholder takes its descriptor's place. Keeping the server's
                        // version names none, so those files stay on the phone for the sweep (they are not in the record).
                        var o = PendingFiles.resolveAll(properties.objectValue ?? [:], uploaded.ofEntries)
                        let notPlaced = uploaded.ofEntries.filter { _, d in !JSONValue.object(o).jsonString.contains(d["key"]?.stringValue ?? "\u{0}") }.keys
                        photoIds.removeAll { notPlaced.contains($0) }
                        // The photos the record already has are read only when a question's own photos are being added to them.
                        if !uploaded.answers.isEmpty {
                            let live = try await liveProperties(row, base: base)
                            for (question, added) in uploaded.answers { o[question] = Self.mergeDescriptors(existing: o[question] ?? live[question], added: added) }
                        }
                        properties = .object(o)
                    }
                }
                // A placeholder still in the write means a file for it is missing: it is not sent without the photo.
                if case .object(let o) = properties { properties = .object(try Self.resolved(o)) }
                _ = try await api.patchFeature(dataLayerId: row.dataLayerId, layerKey: row.layerKey, collectionId: row.collectionId, globalId: featureId,
                                               properties: properties, geometry: geometry, baseObservationId: base, checkOnly: false)
            case .delete(let featureId, let base):
                let links = RelatedLinks.decode(try? await db.form(id: RelatedLinks.key(row.collectionId))) ?? []
                let cascade = !RelatedLinks.cascadesFrom(links, dataLayerId: row.dataLayerId, layerKey: row.layerKey).isEmpty
                try await api.deleteFeature(dataLayerId: row.dataLayerId, layerKey: row.layerKey, collectionId: row.collectionId, globalId: featureId,
                                            baseObservationId: base, checkOnly: false, deleteRelated: cascade)
            case .post(let globalId, let properties, let geometry):
                try await api.insertFeature(dataLayerId: row.dataLayerId, layerKey: row.layerKey, collectionId: row.collectionId, globalId: globalId,
                                            geometry: geometry, properties: properties)
            }
        } catch let e as PortalError {
            guard case .conflict(_, let code) = e, code == "feature-conflict" else { throw e }
            var parked = row
            parked.syncStatus = "rejected"
            parked.mayHaveReachedServer = true
            parked.failureJson = Self.message("sync.conflict", ["serverMessage": e.message]).jsonString
            // "null" (deleted on the server) only when the portal answered with no feature. A read that failed keeps what was
            // parked before, so a dropped signal never turns a live feature into a deleted one.
            let live = await currentFeature(row)
            let gone = live == nil ? await featureIsGone(row) : false
            parked.conflictCurrentJson = Self.parkedCurrent(live: live?.jsonString, gone: gone, previous: row.conflictCurrentJson)
            parked.retryCount = (row.retryCount ?? 0) + 1
            parked.lastAttemptAt = Self.stamp(now())
            try await db.saveQueueRow(parked)
            return .stillInConflict
        }
        try await db.deleteQueueRow(collectionId: row.collectionId, id: row.id)
        await landed(photoIds, of: row)
        await sweepEntryFiles(collectionId: row.collectionId, scope: scope)
        // The copy on the phone follows what the portal holds now, so the map shows it before the next pull.
        if await ownsCache(row, scope) {
            switch plan {
            case .delete, .noop: try? await db.deleteFeature(collectionId: row.collectionId, dataLayerId: row.dataLayerId, layerKey: row.layerKey, globalId: row.globalId)
            case .patch: await cacheUpdated(row, sent: nil)
            case .post: break
            case .unavailable: break
            }
        }
        return .cleared
    }

    /// The photos the record has, for the version this write is based on. The live feature's own list when it is still that
    /// version, else the version parked at conflict time when that is the very version the write is based on. A list from any
    /// other version could bring back a photo somebody removed or drop one they added, so then nothing is sent, the row
    /// stays queued, and the next try plans again.
    private func liveProperties(_ row: QueueRecord, base: String?) async throws -> JSONObject {
        let unreadable = LiveRecordUnreadable()
        if let live = await currentFeature(row), let props = live["properties"]?.objectValue {
            guard base == nil || props["_observation_id"]?.stringValue == base else { throw unreadable }
            return props
        }
        guard let parked = row.conflictCurrentJson.flatMap({ JSONValue.parse($0) })?["properties"]?.objectValue,
              base == nil || parked["_observation_id"]?.stringValue == base else { throw unreadable }
        return parked
    }
}

/// The portal's current version of a record, and the parked one, could not be read, so a photo could not join the photos it
/// already has. The record was not changed (the new photos may already be on the portal). Shown by the Outbox after a
/// re-apply, in the person's language, through `localizedDescription`.
struct LiveRecordUnreadable: LocalizedError {
    var errorDescription: String? { String(localized: "outbox_reason_live_unreadable") }
}
