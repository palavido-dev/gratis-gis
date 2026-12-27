// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The layer rules of a collection's layers, as the last download read them, kept in the `form` table (the key Android
/// uses). Only the `link` rules run on the device; the server runs all of them. Port of Android's `LayerRules`.
/// Design: plan/place-to-link-design.md.
enum LayerRules {
    static func key(_ collectionId: String) -> String { "layer-rules:" + collectionId }

    /// The map key of one layer's rules.
    static func layerKey(_ dataLayerId: String, _ layerKey: String) -> String { "\(dataLayerId):\(layerKey)" }

    static func encode(_ rules: [String: JSONValue]) -> String { JSONValue.object(rules).jsonString }

    static func decode(_ text: String?) -> [String: JSONValue] {
        guard let text, case .object(let o)? = JSONValue.parse(text) else { return [:] }
        return o
    }

    static func load(db: FieldDatabase, collectionId: String) async -> [String: JSONValue] {
        decode(try? await db.form(id: key(collectionId))?.schemaJson)
    }

    /// Keeps this download's rules. `read` has an entry (possibly empty) for every layer read this time: it replaces what
    /// was kept for that layer, so removing the rules clears them. A layer not read keeps the rules it had.
    static func store(db: FieldDatabase, collectionId: String, read: [String: JSONValue]) async throws {
        try await db.upsert(await record(db: db, collectionId: collectionId, read: read))
    }

    /// The row `store` would write, for a caller that saves it together with other rows.
    static func record(db: FieldDatabase, collectionId: String, read: [String: JSONValue]) async -> FormRecord {
        var kept = await load(db: db, collectionId: collectionId).filter { read[$0.key] == nil }
        for (k, v) in read { if case .array(let a) = v, !a.isEmpty { kept[k] = v } }
        return FormRecord(id: key(collectionId), schemaJson: encode(kept), requiredEngineVersion: nil,
                          cachedAt: SubmissionRecord.stamp(Date()))
    }

    /// The enabled `link` rules of a layer's rules array.
    static func linkRules(_ rules: JSONValue?) -> [JSONValue] {
        guard case .array(let all)? = rules else { return [] }
        return all.filter { r in
            guard case .object(let o) = r, o["kind"]?.stringValue == "link" else { return false }
            if case .bool(false)? = o["enabled"] { return false }
            return true
        }
    }
}

/// What the link rules made of a new record: the properties to save, and the choices still to ask.
struct ParentLinkResult {
    var properties: [String: JSONValue]
    var choices: [ParentChoice]
    /// What the parent is called, by rule id: the rule's source layer.
    var parentNames: [String: String]
}

/// Runs a layer's `link` rules on the device for a record placed on the map: finds the parent the point falls in from the
/// parent features the phone holds. Port of Android's `ParentLinker`; the server runs the same rules on every write and
/// has the last word, so a rule whose parents are not cached here is skipped, not guessed.
struct ParentLinker {
    let db: FieldDatabase
    let engine: FieldEngine

    /// `account` is whose phone copy the parents are read from. Another person's copy is never used: the portal decides then.
    func apply(collectionId: String, layer: LayerRecord, properties: [String: JSONValue], geometry: JSONValue?,
               account: AccountScope?) async throws -> ParentLinkResult {
        let none = ParentLinkResult(properties: properties, choices: [], parentNames: [:])
        guard let geometry, geometry != .null else { return none }
        guard let account, account.hasDownloadedCopy(try await db.collection(id: collectionId)) else { return none }
        let all = await LayerRules.load(db: db, collectionId: collectionId)
        let rules = LayerRules.linkRules(all[LayerRules.layerKey(layer.dataLayerId, layer.layerKey)])
        if rules.isEmpty { return none }
        let layers = try await db.layers(collectionId: collectionId).filter { $0.dataLayerId == layer.dataLayerId }
        var sources: [JSONValue] = []
        var names: [String: String] = [:]
        var seen = Set<String>()
        for rule in rules {
            guard let name = rule["source"]?.stringValue else { continue }
            if let id = rule["id"]?.stringValue { names[id] = name }
            // Two layers with the same label are ambiguous: skip the rule, as the portal does, and let it decide.
            guard seen.insert(name.lowercased()).inserted else { continue }
            let matches = layers.filter { $0.label.lowercased() == name.lowercased() }
            guard matches.count == 1, let src = matches.first else { continue }
            let rows = try await db.features(collectionId: collectionId, dataLayerId: src.dataLayerId, layerKey: src.layerKey)
            let features: [JSONValue] = rows.compactMap { row in
                guard case .object(let f)? = JSONValue.parse(row.featureJson) else { return nil }
                return .object(["id": .string(row.globalId), "properties": f["properties"] ?? .object([:]), "geometry": f["geometry"] ?? .null])
            }
            if features.isEmpty { continue }
            sources.append(.object(["name": .string(name), "fields": .array([]), "rows": .array([]), "features": .array(features)]))
        }
        if sources.isEmpty { return none }
        let fields = JSONValue.parse(layer.fieldsJson) ?? .array([])
        var args: [String: JSONValue] = [
            "rules": .array(rules), "fields": fields, "properties": .object(properties),
            "operation": .string("create"), "geometry": geometry, "sources": .array(sources)]
        // The same two inputs every other rules call passes (the engine counts the parent key as a string field).
        if let key = await DeviceRules.parentKeyColumn(db: db, collectionId: collectionId, layer: layer) { args["parentKeyColumn"] = .string(key) }
        if let zone = await RuleTimeZone.load(db: db, dataLayerId: layer.dataLayerId) { args["timeZone"] = .string(zone) }
        let result = try await engine.callJSON("rules.apply", .object(args))
        guard case .object(let o) = result else { return none }
        let next = o["properties"]?.objectValue ?? properties
        return ParentLinkResult(properties: next, choices: ParentChoices.read(o["needsChoice"]), parentNames: names)
    }
}
