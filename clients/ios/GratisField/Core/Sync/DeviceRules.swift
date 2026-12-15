// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// What the device needs from the portal to run a layer's calculation and check rules: which pick list each rule
/// source name means, and that list. Same two routes the PWA reads (`device-rule-sources.ts`).
protocol RuleListAPI: AnyObject {
    /// `GET /api/items/{id}/rule-lists`: for each layer with rules, the pick list item the portal resolves each source name to
    /// (as the layer's owner), or nil when it found none, and the org's time zone. `layerKey` asks for one layer.
    func ruleLists(dataLayerId: String, layerKey: String?) async throws -> RuleListsAnswer
    func getItem(id: String) async throws -> ItemSummary
}

/// The portal's answer to the rule-lists route.
struct RuleListsAnswer: Equatable {
    var lists: [String: [String: String?]]
    /// The org's IANA zone, which the server's rules use for `today()`; nil from a portal that does not say.
    var timeZone: String?
}

/// The org's time zone for rules, kept per data layer from the last answer so a save with no signal uses it. With none known
/// the rules run as UTC, as the server did before, and the server's own run at sync is the record.
enum RuleTimeZone {
    static func key(_ dataLayerId: String) -> String { "rule-tz:" + dataLayerId }

    static func load(db: FieldDatabase, dataLayerId: String) async -> String? {
        guard let row = try? await db.form(id: key(dataLayerId)), case .string(let zone)? = JSONValue.parse(row.schemaJson), !zone.isEmpty else { return nil }
        return zone
    }

    static func store(db: FieldDatabase, dataLayerId: String, zone: String) async {
        try? await db.upsert(FormRecord(id: key(dataLayerId), schemaJson: JSONValue.string(zone).jsonString,
                                        requiredEngineVersion: nil, cachedAt: SubmissionRecord.stamp(Date())))
    }
}

/// A pick list held for a rule: the name the rule reads it by and the item it came from.
struct RuleListCopy: Equatable {
    var name: String
    var itemId: String
    var data: JSONValue
}

/// Pick lists kept for layer rules, one row per (data layer, layer key, lower-case name) in the `form` table. Two layers
/// that use one name for different lists stay apart, and a name the portal no longer resolves is removed from disk, so an
/// old list cannot come back offline. Port of the PWA's `ruleListKey` cache.
enum RuleLists {
    static let keyPrefix = "rule-list:"

    static func key(_ dataLayerId: String, _ layerKey: String, _ name: String) -> String {
        layerPrefix(dataLayerId, layerKey) + name.lowercased()
    }

    static func layerPrefix(_ dataLayerId: String, _ layerKey: String) -> String {
        "\(keyPrefix)\(dataLayerId)|\(layerKey)|"
    }

    static func load(db: FieldDatabase, dataLayerId: String, layerKey: String) async -> [RuleListCopy] {
        let rows = (try? await db.forms(idPrefix: layerPrefix(dataLayerId, layerKey))) ?? []
        return rows.compactMap { row in
            guard let doc = JSONValue.parse(row.schemaJson), let name = doc["name"]?.stringValue,
                  let itemId = doc["itemId"]?.stringValue, let data = doc["data"] else { return nil }
            return RuleListCopy(name: name, itemId: itemId, data: data)
        }
    }

    static func store(db: FieldDatabase, dataLayerId: String, layerKey: String, copy: RuleListCopy) async throws {
        let doc: JSONValue = .object(["name": .string(copy.name), "itemId": .string(copy.itemId), "data": copy.data])
        try await db.upsert(FormRecord(id: key(dataLayerId, layerKey, copy.name), schemaJson: doc.jsonString,
                                       requiredEngineVersion: nil, cachedAt: SubmissionRecord.stamp(Date())))
    }

    static func remove(db: FieldDatabase, dataLayerId: String, layerKey: String, name: String) async throws {
        try await db.deleteForm(id: key(dataLayerId, layerKey, name))
    }
}

/// Runs a layer's `calculate` and `constraint` rules on the device when a record is saved. The server runs the same rules on
/// every write and has the last word; this lets the collector see the filled value, and be refused by a blocking check, with
/// no signal. Link rules have their own path (`ParentLinker`). Brief: plan/attribute-rules-port-brief.md.
enum DeviceRules {
    /// The first engine whose `rules.apply` takes `parentKeyColumn` (8 added the pick list case). An older one leaves every rule to the server.
    static let minEngineVersion = 9

    /// A save never waits longer than this on the network for a pick list before using the copy it holds.
    static let fetchCapSeconds: Double = 2

    /// Enabled calculation and check rules of a layer's rules array.
    static func rulesOf(_ rules: JSONValue?) -> [JSONValue] {
        guard case .array(let all)? = rules else { return [] }
        return all.filter { r in
            guard case .object(let o) = r, let kind = o["kind"]?.stringValue, kind == "calculate" || kind == "constraint" else { return false }
            if case .bool(false)? = o["enabled"] { return false }
            return true
        }
    }

    /// One pick list entry as a flat row a rule can read: `code`, `label`, `description` when it has one, then every declared
    /// column (`""` when the entry has no value for it). Same as `pickListRuleRow` in shared-types.
    static func row(entry: JSONValue, columns: [JSONValue]) -> JSONValue {
        var out: [String: JSONValue] = [:]
        if let code = entry["code"] { out["code"] = code }
        if let label = entry["label"] { out["label"] = label }
        if let description = entry["description"] { out["description"] = description }
        for column in columns {
            guard let key = column["key"]?.stringValue else { continue }
            out[key] = .string(entry["values"]?[key]?.stringValue ?? "")
        }
        return .object(out)
    }

    /// A pick list's data as a rule source named `name`: string fields for `code`, `label`, `description` and each column.
    static func source(name: String, data: JSONValue) -> JSONValue {
        let columns = data["columns"]?.arrayValue ?? []
        var keys = ["code", "label", "description"]
        for column in columns {
            if let key = column["key"]?.stringValue, !keys.contains(key) { keys.append(key) }
        }
        let rows = (data["entries"]?.arrayValue ?? []).map { row(entry: $0, columns: columns) }
        return .object([
            "name": .string(name),
            "fields": .array(keys.map { .object(["name": .string($0), "type": .string("string")]) }),
            "rows": .array(rows),
        ])
    }

    // MARK: lists

    /// `operation`, or a timeout error when it takes longer than `seconds`.
    static func capped<T: Sendable>(seconds: Double, _ operation: @escaping @Sendable () async throws -> T) async throws -> T {
        try await withThrowingTaskGroup(of: T.self) { group in
            group.addTask { try await operation() }
            group.addTask {
                try await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
                throw URLError(.timedOut)
            }
            defer { group.cancelAll() }
            guard let first = try await group.next() else { throw URLError(.timedOut) }
            return first
        }
    }

    /// Whether a failed list fetch means the list is gone or off limits to this account, as against a poor link.
    static func isGone(_ error: Error) -> Bool {
        guard let portal = error as? PortalError else { return false }
        switch portal {
        case .notFound: return true
        case .auth(let status, _, _): return status == 403
        default: return false
        }
    }

    /// Asks the portal which pick list each rule name of one layer means and keeps those lists. Nil from the portal for a name,
    /// or a 403/404 on its list, removes the kept copy (and the removal is on disk). A slow or failed answer leaves the cache as
    /// it is. Returns false when the portal could not be asked at all.
    @discardableResult
    static func refresh(db: FieldDatabase, api: RuleListAPI, dataLayerId: String, layerKey: String, capSeconds: Double) async -> Bool {
        let answer: RuleListsAnswer
        do {
            answer = try await capped(seconds: capSeconds) { try await api.ruleLists(dataLayerId: dataLayerId, layerKey: layerKey) }
        } catch {
            return false
        }
        if let zone = answer.timeZone, !zone.isEmpty { await RuleTimeZone.store(db: db, dataLayerId: dataLayerId, zone: zone) }
        let byName = answer.lists[layerKey] ?? [:]
        // A kept copy of a name the portal no longer lists for this layer goes too (its rules changed after the download, or
        // the layer lost them): never keep a guess the portal gave up.
        let listed = Set(byName.keys.map { $0.lowercased() })
        let prefix = RuleLists.layerPrefix(dataLayerId, layerKey)
        for row in (try? await db.forms(idPrefix: prefix)) ?? [] where !listed.contains(String(row.id.dropFirst(prefix.count))) {
            try? await db.deleteForm(id: row.id)
        }
        for (name, id) in byName {
            guard let itemId = id else {
                try? await RuleLists.remove(db: db, dataLayerId: dataLayerId, layerKey: layerKey, name: name)
                continue
            }
            do {
                let item = try await capped(seconds: capSeconds) { try await api.getItem(id: itemId) }
                if let data = item.data {
                    try? await RuleLists.store(db: db, dataLayerId: dataLayerId, layerKey: layerKey,
                                               copy: RuleListCopy(name: name, itemId: itemId, data: data))
                }
            } catch {
                if isGone(error) { try? await RuleLists.remove(db: db, dataLayerId: dataLayerId, layerKey: layerKey, name: name) }
            }
        }
        return true
    }

    /// The pick lists a layer's rules read, as rule sources: what the portal says now when it answers in time, else the copy kept.
    static func ruleSources(db: FieldDatabase, api: RuleListAPI?, dataLayerId: String, layerKey: String) async -> [JSONValue] {
        if let api { await refresh(db: db, api: api, dataLayerId: dataLayerId, layerKey: layerKey, capSeconds: fetchCapSeconds) }
        return await RuleLists.load(db: db, dataLayerId: dataLayerId, layerKey: layerKey).map { source(name: $0.name, data: $0.data) }
    }

    // MARK: running

    struct Outcome: Equatable {
        var properties: [String: JSONValue]
        /// The fields a rule filled or changed.
        var changed: [String]
        /// Messages of the blocking checks that failed; the save is refused when this is not empty.
        var blocked: [String]
        /// Messages of failed checks set to warn: shown once, then the same record goes through.
        var warnings: [String] = []
    }

    /// Runs the layer's calculation and check rules on one record. Nil when there is nothing to run here (no such rules, an
    /// older engine) or the engine could not (an error must not block the save; the portal decides).
    static func run(db: FieldDatabase, engine: FieldEngine, api: RuleListAPI?, collectionId: String, layer: LayerRecord,
                    properties: [String: JSONValue], operation: String, changedFields: [String]? = nil,
                    geometry: JSONValue? = nil) async -> Outcome? {
        guard engine.info.engineVersion >= minEngineVersion else { return nil }
        let all = await LayerRules.load(db: db, collectionId: collectionId)
        let rules = rulesOf(all[LayerRules.layerKey(layer.dataLayerId, layer.layerKey)])
        if rules.isEmpty { return nil }
        let sources = await ruleSources(db: db, api: api, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey)
        let fields = JSONValue.parse(layer.fieldsJson)?.arrayValue ?? []
        let parentKey = await parentKeyColumn(db: db, collectionId: collectionId, layer: layer)
        var args: [String: JSONValue] = [
            "rules": .array(rules), "fields": .array(fields), "properties": .object(properties),
            "operation": .string(operation), "sources": .array(sources),
        ]
        if let parentKey { args["parentKeyColumn"] = .string(parentKey) }
        if let zone = await RuleTimeZone.load(db: db, dataLayerId: layer.dataLayerId) { args["timeZone"] = .string(zone) }
        if let changedFields { args["changedFields"] = .array(changedFields.map { .string($0) }) }
        if let geometry, geometry != .null { args["geometry"] = geometry }
        guard let result = try? await engine.callJSON("rules.apply", .object(args)), case .object(let o) = result else { return nil }
        let failures = o["failures"]?.arrayValue ?? []
        let blocked = failures.compactMap { f -> String? in
            guard f["severity"]?.stringValue == "block" else { return nil }
            return f["message"]?.stringValue
        }
        let warnings = failures.compactMap { f -> String? in
            guard f["severity"]?.stringValue == "warn" else { return nil }
            return f["message"]?.stringValue
        }
        return Outcome(properties: o["properties"]?.objectValue ?? properties,
                       changed: (o["changed"]?.arrayValue ?? []).compactMap(\.stringValue), blocked: blocked, warnings: warnings)
    }

    /// The layer's parent link column when it is a related table, else nil. It is not a declared field, but a rule may read or
    /// fill it: the engine counts it as a string field when it is passed as `parentKeyColumn`, for a record placed on the map
    /// as for one added from its parent, whether or not a rule names it (the same on every platform).
    static func parentKeyColumn(db: FieldDatabase, collectionId: String, layer: LayerRecord) async -> String? {
        let links = RelatedLinks.decode(try? await db.form(id: RelatedLinks.key(collectionId))) ?? []
        return RelatedLinks.parentLinkOf(links, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey)?.fkColumn
    }

    // MARK: download

    /// At download time: for each downloaded layer that has rules, keeps the pick lists they read, so a save with no signal still
    /// fills. A layer with no calculation or check rules is not asked.
    static func downloadLists(db: FieldDatabase, api: RuleListAPI, collectionId: String, layers: [LayerRecord],
                              capSeconds: Double = 20, onFailure: (String) -> Void = { _ in }) async {
        let all = await LayerRules.load(db: db, collectionId: collectionId)
        for layer in layers {
            if rulesOf(all[LayerRules.layerKey(layer.dataLayerId, layer.layerKey)]).isEmpty { continue }
            let ok = await refresh(db: db, api: api, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey, capSeconds: capSeconds)
            if !ok { onFailure(layer.label) }
        }
    }
}

/// Shows a calculation rule's value in the form of a NEW record as the person picks (a species fills its common name), so
/// they see it before saving. Port of `liveFill` (device-rules.ts) and Android's `LiveFill`. It keeps what it last wrote
/// into each target: a target that still holds that value counts as blank and is recalculated when the inputs change, while
/// a value the person typed is kept. Checks are not run here; the save runs them.
final class LiveFill {
    private let targets: Set<String>
    /// Runs the rules on a record as a new one and answers its properties (nil when it could not).
    private let run: ([String: JSONValue]) async -> [String: JSONValue]?
    private var written: [String: JSONValue] = [:]

    init(targets: Set<String>, run: @escaping ([String: JSONValue]) async -> [String: JSONValue]?) {
        self.targets = targets
        self.run = run
    }

    /// The target values to change in `record`, by field (nil clears one). Empty when nothing changes.
    func changes(_ record: [String: JSONValue]) async -> [(field: String, value: JSONValue?)] {
        // A value this function wrote counts as blank, so a changed pick refills it.
        var input = record
        for k in targets where written[k] != nil && record[k] == written[k] { input.removeValue(forKey: k) }
        guard let next = await run(input) else { return [] }
        var out: [(field: String, value: JSONValue?)] = []
        for k in targets.sorted() {
            let was = record[k]
            let now = next[k]
            if now != was { out.append((k, now)) }
            if let now, now != was { written[k] = now } else if now == nil { written.removeValue(forKey: k) }
        }
        return out
    }

    /// Nil when the layer has no calculation rules, the engine is too old, or no list is on hand to read.
    static func create(db: FieldDatabase, engine: FieldEngine, api: RuleListAPI?, collectionId: String, layer: LayerRecord) async -> LiveFill? {
        guard engine.info.engineVersion >= DeviceRules.minEngineVersion else { return nil }
        let all = await LayerRules.load(db: db, collectionId: collectionId)
        let rules = DeviceRules.rulesOf(all[LayerRules.layerKey(layer.dataLayerId, layer.layerKey)])
            .filter { $0["kind"]?.stringValue == "calculate" && $0["field"]?.stringValue != nil }
        if rules.isEmpty { return nil }
        let sources = await DeviceRules.ruleSources(db: db, api: api, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey)
        if sources.isEmpty { return nil }
        let fields = JSONValue.parse(layer.fieldsJson)?.arrayValue ?? []
        let parentKey = await DeviceRules.parentKeyColumn(db: db, collectionId: collectionId, layer: layer)
        let zone = await RuleTimeZone.load(db: db, dataLayerId: layer.dataLayerId)
        let targets = Set(rules.compactMap { $0["field"]?.stringValue })
        return LiveFill(targets: targets) { input in
            var args: [String: JSONValue] = [
                "rules": .array(rules), "fields": .array(fields), "properties": .object(input),
                "operation": .string("create"), "sources": .array(sources)]
            if let parentKey { args["parentKeyColumn"] = .string(parentKey) }
            if let zone { args["timeZone"] = .string(zone) }
            guard let result = try? await engine.callJSON("rules.apply", .object(args)), case .object(let o) = result else { return nil }
            return o["properties"]?.objectValue
        }
    }
}
