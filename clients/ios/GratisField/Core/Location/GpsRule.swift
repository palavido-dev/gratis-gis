// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The collection owner's GPS accuracy requirement (plan/gps-accuracy-contract.md, section 1).
enum GpsRequirement {
    static let range: ClosedRange<Double> = 0.1...1000

    /// `gpsAccuracy.requiredM` from a collection's `data` JSON, or nil when absent, null or out of range.
    static func requiredM(dataJson: String?) -> Double? {
        guard let dataJson, let value = JSONValue.parse(dataJson) else { return nil }
        guard case .object(let block)? = value["gpsAccuracy"], case .number(let v)? = block["requiredM"] else { return nil }
        return range.contains(v) ? v : nil
    }
}

/// The collection owner's "confirm location after capture" setting (`confirmLocation` in the collection's `data`).
enum ConfirmLocation {
    /// True only when the setting is the boolean true.
    static func enabled(dataJson: String?) -> Bool {
        guard let dataJson, let value = JSONValue.parse(dataJson), case .bool(true)? = value["confirmLocation"] else { return false }
        return true
    }
}

/// The utility network the owner linked to a collection (`networkId` in the collection's `data`).
enum CollectionNetwork {
    /// The linked network's id, or nil when none is set or the value is not a non-empty string.
    static func id(dataJson: String?) -> String? {
        guard let dataJson, let value = JSONValue.parse(dataJson), case .string(let id)? = value["networkId"], !id.isEmpty else { return nil }
        return id
    }

    /// The networks some collection in the list is linked to.
    static func linkedIds(_ dataJsons: [String?]) -> Set<String> {
        Set(dataJsons.compactMap { id(dataJson: $0) })
    }
}

/// The GPS accuracy rule's answer, computed by the shared engine (so no rule lives in Swift).
struct FixVerdict: Equatable {
    /// The requirement in force: the stricter of the collection's and the device's, nil when there is none.
    var requiredM: Double?
    /// The fix meets the requirement (or there is none).
    var ok: Bool
    /// The point should be flagged `gps_below_requirement`.
    var flag: Bool

    static let noRequirement = FixVerdict(requiredM: nil, ok: true, flag: false)
}

/// The two GPS decisions capture asks the shared engine.
protocol GpsRuling {
    /// Judge a fix of `accuracyM` against the stricter of `collectionM` and the device's `userM`. `accuracyM`
    /// nil means no fix although one was intended.
    func judge(accuracyM: Double?, collectionM: Double?, userM: Double?) async throws -> FixVerdict

    /// `properties` with the layer's GPS metadata columns filled from `fix`, when `geometry` is a point placed
    /// at that fix. A value already in `properties` wins, except the review flag, which a true replaces.
    func stampGps(fields: JSONValue, properties: JSONObject, geometry: JSONValue?, fix: GpsFix?,
                  requiredAccuracyM: Double?) async throws -> JSONObject
}

struct FieldEngineGps: GpsRuling {
    let engine: FieldEngine

    func judge(accuracyM: Double?, collectionM: Double?, userM: Double?) async throws -> FixVerdict {
        func num(_ v: Double?) -> JSONValue { v.map { .number($0) } ?? .null }
        let args: JSONValue = .object(["accuracyM": num(accuracyM), "collectionM": num(collectionM), "userM": num(userM)])
        guard case .object(let o) = try await engine.callJSON("gps.accuracy", args) else {
            throw FormEngineError(message: "gps.accuracy returned a non-object")
        }
        var required: Double?
        if case .number(let n)? = o["requiredM"] { required = n }
        var ok = false
        if case .bool(let b)? = o["ok"] { ok = b }
        var flag = false
        if case .bool(let b)? = o["flag"] { flag = b }
        return FixVerdict(requiredM: required, ok: ok, flag: flag)
    }

    func stampGps(fields: JSONValue, properties: JSONObject, geometry: JSONValue?, fix: GpsFix?,
                  requiredAccuracyM: Double?) async throws -> JSONObject {
        guard let fix else { return properties }
        let args: JSONValue = .object([
            "fields": fields,
            "properties": .object(properties),
            "geometry": geometry ?? .null,
            "fix": fix.engineJSON,
            "requiredAccuracyM": requiredAccuracyM.map { .number($0) } ?? .null,
        ])
        guard case .object(let o) = try await engine.callJSON("feature.stampGps", args) else { return properties }
        return o
    }
}
