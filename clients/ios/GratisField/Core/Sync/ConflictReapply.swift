// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Whether the feature a refused edit was about is still on the server, and which version it is at now.
struct ConflictLiveHead: Equatable {
    var exists: Bool
    /// The `_observation_id` of the live feature, when it is still there.
    var observationId: String?
}

/// The write that re-applies an edit the server refused as a conflict (Android `ConflictReapplyPlan`).
///
/// - update and the feature is live: PATCH with the live version as its base
/// - update and the feature is gone: POST it again under the same id
/// - delete and the feature is live: DELETE with the live version as its base
/// - delete and the feature is gone: nothing to write
enum ConflictReapplyPlan: Equatable {
    case patch(featureId: String, properties: JSONValue, geometry: JSONValue?, baseObservationId: String?)
    case delete(featureId: String, baseObservationId: String?)
    case post(globalId: String, properties: JSONValue, geometry: JSONValue?)
    /// The feature is already gone: nothing to write.
    case noop
    case unavailable(reason: String)
}

enum ConflictReapply {
    /// Drops `_`-prefixed system keys before a re-apply write. The read path inlines `_global_id`, `_observation_id` and
    /// the like; writing them back would freeze stale editor tracking into the record.
    static func stripUserProperties(_ props: JSONValue?) -> JSONValue {
        guard let object = props?.objectValue else { return .object([:]) }
        return .object(object.filter { !$0.key.hasPrefix("_") })
    }

    /// The live head named by a parked `conflictCurrentJson` (or one feature read from the server). The literal `null`,
    /// blank or nothing means the feature was deleted in between.
    static func liveHead(currentJson: String?) -> ConflictLiveHead {
        guard let text = currentJson?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty, text != "null",
              let parsed = JSONValue.parse(text) else { return ConflictLiveHead(exists: false) }
        if parsed == .null { return ConflictLiveHead(exists: false) }
        guard parsed.objectValue != nil else { return ConflictLiveHead(exists: true) }
        return ConflictLiveHead(exists: true, observationId: parsed["properties"]?["_observation_id"]?.stringValue)
    }

    static func plan(_ row: QueueRecord, live: ConflictLiveHead) -> ConflictReapplyPlan {
        if row.op == "delete" {
            return live.exists ? .delete(featureId: row.globalId, baseObservationId: live.observationId) : .noop
        }
        guard row.op == "update" || row.op == "insert" else { return .unavailable(reason: "unsupported-op") }
        let parsed = row.propertiesJson.flatMap { JSONValue.parse($0) }
        if parsed?.objectValue == nil && row.op == "update" { return .unavailable(reason: "missing-losing-side") }
        let properties = stripUserProperties(parsed)
        var geometry = row.geometryJson.flatMap { JSONValue.parse($0) }
        if geometry == .null { geometry = nil }
        if !live.exists { return .post(globalId: row.globalId, properties: properties, geometry: geometry) }
        return .patch(featureId: row.globalId, properties: properties, geometry: geometry, baseObservationId: live.observationId)
    }
}

/// What happened when a plan was applied.
enum ReapplyOutcome: Equatable {
    /// The write landed (or there was nothing left to write): the row is gone.
    case cleared
    /// Somebody edited the feature again: the row stays parked with the fresher server version.
    case stillInConflict
}
