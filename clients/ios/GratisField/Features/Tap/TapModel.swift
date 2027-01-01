// SPDX-License-Identifier: AGPL-3.0-or-later
import Combine
import Foundation

/// One record a tap made this session, newest first.
struct TapCaptured: Identifiable, Equatable {
    let id: String
    let label: String
    let accuracyM: Double?
    let belowRequirement: Bool
}

/// A built, stamped, rule-checked record that is not queued yet (waiting for the person to confirm the spot).
private struct TapPrepared {
    let button: TapButton
    let layer: LayerRecord
    let scope: AccountScope
    let geometry: JSONValue
    let properties: [String: JSONValue]
    let accuracyM: Double?
    let flagged: Bool
    let required: Double?
}

/// What the confirm card shows for the tap that is waiting.
struct TapConfirm: Equatable {
    let label: String
    let belowRequirement: Bool
    let accuracyM: Double?
}

/// Tap mode of one collection: the owner's board of tap buttons, and what one tap does. A tap builds the record in the
/// shared engine (`tap.build`: a point at the fix, the button's presets, the layer's GPS columns), then saves it like
/// any other record: submission stamps, the layer's rules, the queue. No form. A fix worse than the required accuracy is
/// saved with a warning and flagged in the data, the same rule as the form. Mirrors Android's `TapViewModel`.
@MainActor
final class TapModel: ObservableObject {
    @Published private(set) var buttons: [TapButton] = []
    @Published private(set) var loaded = false
    /// Buttons on a layer this person may not add to: shown as unavailable, never tapped into a refused record.
    @Published private(set) var noAdd: Set<String> = []
    @Published private(set) var busy = false
    /// Why a tap did not save, or that a coarse fix was saved with a warning.
    @Published private(set) var message: String?
    @Published private(set) var recent: [TapCaptured] = []
    /// A tap waiting for the person to confirm the spot (the collection's confirm setting, or the button's own flag).
    @Published private(set) var confirming: TapConfirm?
    private var pending: TapPrepared?

    private let collectionId: String
    private let db: FieldDatabase
    private let engine: FieldEngine
    private let scope: () async -> AccountScope?
    private let location: LocationService
    private let userRequiredM: () -> Double?
    private let ruleLists: RuleListAPI?
    /// Told when a record is queued (so the Undo bar offers it) and when queuing it failed.
    private let onInserted: (QueueRecord) -> Void
    private let onInsertFailed: (QueueRecord) -> Void
    private var undoneSub: AnyCancellable?

    init(collectionId: String, db: FieldDatabase, engine: FieldEngine, scope: @escaping () async -> AccountScope?,
         location: LocationService, userRequiredM: @escaping () -> Double?, ruleLists: RuleListAPI?,
         onInserted: @escaping (QueueRecord) -> Void = { _ in }, onInsertFailed: @escaping (QueueRecord) -> Void = { _ in },
         undone: AnyPublisher<String, Never> = Empty().eraseToAnyPublisher()) {
        self.onInserted = onInserted
        self.onInsertFailed = onInsertFailed
        self.collectionId = collectionId
        self.db = db
        self.engine = engine
        self.scope = scope
        self.location = location
        self.userRequiredM = userRequiredM
        self.ruleLists = ruleLists
        // A record that Undo took back leaves the list of what was just captured.
        undoneSub = undone.receive(on: DispatchQueue.main).sink { [weak self] id in
            self?.recent.removeAll { $0.id == id }
        }
    }

    /// Reads which buttons may add again, after a sync stored a fresh answer: one that became allowed (or refused) follows it.
    func recheck() async {
        var refused = Set<String>()
        for b in buttons where !(await mayAdd(b)) { refused.insert(b.id) }
        noAdd = refused
    }

    func load() async {
        let board = TapBoard.buttons(dataJson: await ownCollection()?.dataJson)
        var refused = Set<String>()
        for b in board where !(await mayAdd(b)) { refused.insert(b.id) }
        buttons = board
        noAdd = refused
        loaded = true
    }

    /// The layer's own Add setting with this person's stored answer laid over it, the same as every other Add control.
    private func mayAdd(_ button: TapButton) async -> Bool {
        guard let layer = try? await db.layers(collectionId: collectionId)
            .first(where: { $0.dataLayerId == button.dataLayerId && $0.layerKey == button.layerKey }) else { return true }
        let lowered = await CollectionFieldAccess.lowerAdd(db: db, collectionId: collectionId, scope: await scope(), layers: [layer])
        return lowered.first?.addable ?? true
    }

    /// The collection's copy on this phone when it belongs to the signed-in account on this portal, else nil.
    private func ownCollection() async -> CollectionRecord? {
        guard let scope = await scope(), let row = try? await db.collection(id: collectionId), scope.ownsCollection(row) else { return nil }
        return row
    }

    func tap(_ button: TapButton) {
        guard !busy, confirming == nil else { return }
        busy = true
        message = nil
        Task {
            defer { busy = false }
            do { message = try await save(button) } catch { message = error.localizedDescription }
        }
    }

    /// The person confirmed the spot: the waiting tap is saved.
    func confirmSave() {
        guard let p = pending, !busy else { return }
        busy = true
        pending = nil
        confirming = nil
        Task {
            defer { busy = false }
            do { message = try await commit(p) } catch { message = error.localizedDescription }
        }
    }

    /// The person turned the waiting tap down: nothing is saved.
    func confirmDiscard() {
        pending = nil
        confirming = nil
    }

    /// Saves one record for `button`; returns the line to show, or nil when nothing needs saying.
    private func save(_ button: TapButton) async throws -> String? {
        guard let scope = await scope() else { return String(localized: "tap_signed_out") }
        guard let collection = await ownCollection() else { return String(format: String(localized: "tap_layer_gone"), button.label) }
        guard let layer = try await db.layers(collectionId: collectionId)
            .first(where: { $0.dataLayerId == button.dataLayerId && $0.layerKey == button.layerKey }) else {
            return String(format: String(localized: "tap_layer_gone"), button.label)
        }
        guard await mayAdd(button) else { return String(localized: "tap_no_add") }
        guard let fix = location.fix, fix.ageMs(GpsFix.nowElapsedMs()) <= CaptureModel.staleAfterMs else {
            return String(localized: "tap_need_fix")
        }
        let fields = JSONValue.parse(layer.fieldsJson) ?? .array([])
        func num(_ v: Double?) -> JSONValue { v.map { .number($0) } ?? .null }
        let args: JSONValue = .object([
            "button": .object([
                "id": .string(button.id), "label": .string(button.label), "dataLayerId": .string(button.dataLayerId),
                "layerKey": .string(button.layerKey), "values": button.values,
            ]),
            "fields": fields,
            "fix": fix.engineJSON,
            "collectionRequiredM": num(GpsRequirement.requiredM(dataJson: collection.dataJson)),
            "userRequiredM": num(userRequiredM()),
        ])
        guard case .object(let built) = try await engine.callJSON("tap.build", args),
              let geometry = built["geometry"],
              case .object(let properties)? = built["properties"] else {
            throw FormEngineError(message: "tap.build returned an unexpected answer")
        }
        var flagged = false
        if case .object(let verdict)? = built["verdict"], case .bool(let f)? = verdict["flag"] { flagged = f }
        var required: Double?
        if case .number(let r)? = built["requiredM"] { required = r }

        let context: JSONValue = .object(["userId": .string(scope.userId), "capturedAt": .string(FormCaptureModel.now())])
        guard case .object(var stamped) = try await engine.callJSON(
            "feature.stamp", .object(["fields": fields, "properties": .object(properties), "context": context])) else {
            throw FormEngineError(message: "feature.stamp returned a non-object")
        }
        // The layer's calculation and check rules. A blocking check refuses the tap with its message; one that only warns
        // does not hold a tap up. The portal runs the same rules and has the last word.
        if let ruled = await DeviceRules.run(db: db, engine: engine, api: ruleLists, collectionId: collectionId, layer: layer,
                                             properties: stamped, operation: "create", geometry: geometry) {
            if !ruled.blocked.isEmpty { return ruled.blocked.joined(separator: " ") }
            stamped = ruled.properties
        }
        let prepared = TapPrepared(button: button, layer: layer, scope: scope, geometry: geometry, properties: stamped,
                                   accuracyM: fix.accuracyM, flagged: flagged, required: required)
        // The same "confirm location after capture" as My location: the collection's setting, or the button's own flag.
        if button.confirmOnMap || ConfirmLocation.enabled(dataJson: collection.dataJson) {
            pending = prepared
            confirming = TapConfirm(label: button.label, belowRequirement: flagged, accuracyM: fix.accuracyM)
            return nil
        }
        return try await commit(prepared)
    }

    /// Queues the record; returns the line to show, or nil.
    private func commit(_ p: TapPrepared) async throws -> String? {
        let button = p.button, layer = p.layer, scope = p.scope, geometry = p.geometry, stamped = p.properties
        let flagged = p.flagged, required = p.required
        let globalId = UUID().uuidString
        let row = QueueRecord(
            id: UUID().uuidString, collectionId: collectionId, op: "insert", dataLayerId: layer.dataLayerId,
            layerKey: layer.layerKey, globalId: globalId, geometryJson: geometry.jsonString,
            propertiesJson: JSONValue.object(stamped).jsonString, queuedAt: FormCaptureModel.now(), schemaHash: layer.schemaHash,
            syncStatus: "pending", failureJson: nil, lastAttemptAt: nil, retryCount: nil, ownerUserId: scope.userId,
            baseObservationId: nil, conflictCurrentJson: nil, portal: scope.portal, mayHaveReachedServer: false)
        // Before the insert is queued, so the send that the queue change starts sees the Undo window and waits it out.
        onInserted(row)
        do { try await db.enqueueInsert(row, deletingDraft: globalId) } catch {
            onInsertFailed(row)
            throw error
        }
        recent = Array(([TapCaptured(id: globalId, label: button.label, accuracyM: p.accuracyM, belowRequirement: flagged)] + recent).prefix(8))
        guard flagged else { return nil }
        if let required, let acc = p.accuracyM {
            return String(format: String(localized: "tap_saved_coarse"), button.label, Int(acc), Int(required))
        }
        return String(format: String(localized: "tap_saved_no_accuracy"), button.label)
    }
}
