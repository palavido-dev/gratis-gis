// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// One record a tap made this session, newest first.
struct TapCaptured: Identifiable, Equatable {
    let id: String
    let label: String
    let accuracyM: Double?
    let belowRequirement: Bool
}

/// Tap mode of one collection: the owner's board of tap buttons, and what one tap does. A tap builds the record in the
/// shared engine (`tap.build`: a point at the fix, the button's presets, the layer's GPS columns), then saves it like
/// any other record: submission stamps, the layer's rules, the queue. No form. A fix worse than the required accuracy is
/// saved with a warning and flagged in the data, the same rule as the form. Mirrors Android's `TapViewModel`.
@MainActor
final class TapModel: ObservableObject {
    @Published private(set) var buttons: [TapButton] = []
    @Published private(set) var loaded = false
    @Published private(set) var busy = false
    /// Why a tap did not save, or that a coarse fix was saved with a warning.
    @Published private(set) var message: String?
    @Published private(set) var recent: [TapCaptured] = []

    private let collectionId: String
    private let db: FieldDatabase
    private let engine: FieldEngine
    private let scope: () async -> AccountScope?
    private let location: LocationService
    private let userRequiredM: () -> Double?
    private let ruleLists: RuleListAPI?

    init(collectionId: String, db: FieldDatabase, engine: FieldEngine, scope: @escaping () async -> AccountScope?,
         location: LocationService, userRequiredM: @escaping () -> Double?, ruleLists: RuleListAPI?) {
        self.collectionId = collectionId
        self.db = db
        self.engine = engine
        self.scope = scope
        self.location = location
        self.userRequiredM = userRequiredM
        self.ruleLists = ruleLists
    }

    func load() async {
        buttons = TapBoard.buttons(dataJson: await ownCollection()?.dataJson)
        loaded = true
    }

    /// The collection's copy on this phone when it belongs to the signed-in account on this portal, else nil.
    private func ownCollection() async -> CollectionRecord? {
        guard let scope = await scope(), let row = try? await db.collection(id: collectionId), scope.ownsCollection(row) else { return nil }
        return row
    }

    func tap(_ button: TapButton) {
        guard !busy else { return }
        busy = true
        message = nil
        Task {
            defer { busy = false }
            do { message = try await save(button) } catch { message = error.localizedDescription }
        }
    }

    /// Saves one record for `button`; returns the line to show, or nil when nothing needs saying.
    private func save(_ button: TapButton) async throws -> String? {
        guard let scope = await scope() else { return String(localized: "tap_signed_out") }
        guard let collection = await ownCollection() else { return String(format: String(localized: "tap_layer_gone"), button.label) }
        guard let layer = try await db.layers(collectionId: collectionId)
            .first(where: { $0.dataLayerId == button.dataLayerId && $0.layerKey == button.layerKey }) else {
            return String(format: String(localized: "tap_layer_gone"), button.label)
        }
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
        let globalId = UUID().uuidString
        let row = QueueRecord(
            id: UUID().uuidString, collectionId: collectionId, op: "insert", dataLayerId: layer.dataLayerId,
            layerKey: layer.layerKey, globalId: globalId, geometryJson: geometry.jsonString,
            propertiesJson: JSONValue.object(stamped).jsonString, queuedAt: FormCaptureModel.now(), schemaHash: layer.schemaHash,
            syncStatus: "pending", failureJson: nil, lastAttemptAt: nil, retryCount: nil, ownerUserId: scope.userId,
            baseObservationId: nil, conflictCurrentJson: nil, portal: scope.portal, mayHaveReachedServer: false)
        try await db.enqueueInsert(row, deletingDraft: globalId)
        recent = Array(([TapCaptured(id: globalId, label: button.label, accuracyM: fix.accuracyM, belowRequirement: flagged)] + recent).prefix(8))
        guard flagged else { return nil }
        if let required, let acc = fix.accuracyM {
            return String(format: String(localized: "tap_saved_coarse"), button.label, Int(acc), Int(required))
        }
        return String(format: String(localized: "tap_saved_no_accuracy"), button.label)
    }
}
