// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// A portal that answers the rule list routes from tables the test sets.
private final class StubRuleAPI: RuleListAPI {
    /// layerKey -> name -> pick list item id (nil when the portal found none).
    var lists: [String: [String: String?]] = [:]
    var items: [String: ItemSummary] = [:]
    var itemErrors: [String: Error] = [:]
    var listsError: Error?
    var timeZone: String?

    func ruleLists(dataLayerId: String, layerKey: String?) async throws -> RuleListsAnswer {
        if let listsError { throw listsError }
        guard let layerKey else { return RuleListsAnswer(lists: lists, timeZone: timeZone) }
        return RuleListsAnswer(lists: lists[layerKey].map { [layerKey: $0] } ?? [:], timeZone: timeZone)
    }

    func getItem(id: String) async throws -> ItemSummary {
        if let e = itemErrors[id] { throw e }
        guard let i = items[id] else { throw PortalError.notFound(message: "no \(id)") }
        return i
    }
}

final class DeviceRulesTests: XCTestCase {
    private func engine() throws -> FieldEngine { try FieldEngine.load(from: Bundle(for: FieldEngine.self)) }

    private func pickList(_ id: String, title: String, entries: String, columns: String = "[]") -> ItemSummary {
        let body = #"{"id":"\#(id)","title":"\#(title)","type":"pick_list","data":{"version":1,"columns":\#(columns),"entries":\#(entries)}}"#
        return try! JSONDecoder().decode(ItemSummary.self, from: Data(body.utf8))
    }

    private let species = #"[{"code":"QUAG","label":"Quercus agrifolia","description":"Coastal woodland","values":{"common_name":"Coast live oak"}},{"code":"PLRA","label":"Platanus racemosa","values":{"common_name":"Western sycamore"}}]"#
    private let column = #"[{"key":"common_name","label":"Common name"}]"#

    private let fields = """
    [{"name":"species","type":"string","label":"species","nullable":true},
     {"name":"common_name","type":"string","label":"common_name","nullable":true},
     {"name":"dbh","type":"number","label":"dbh","nullable":true}]
    """
    private let rules = """
    [{"id":"common","kind":"calculate","field":"common_name","trigger":"both","expression":"lookup(layer('Species'), 'code', {{species}}, 'common_name')","overwrite":"empty"},
     {"id":"big","kind":"constraint","trigger":"both","severity":"block","expression":"{{dbh}} < 100","message":"A trunk that wide needs a note."}]
    """

    private func world(_ rulesJson: String? = nil, dataLayerId: String = "dl", layerKey: String = "trees") async throws -> (FieldDatabase, LayerRecord) {
        let db = try FieldDatabase()
        let layer = LayerRecord(collectionId: "c1", dataLayerId: dataLayerId, layerKey: layerKey, label: "Trees", geometryType: "Point",
                                fieldsJson: fields, schemaHash: "h", editingPolicy: "open", addable: true, boundFormItemId: nil)
        try await db.upsert(layer)
        let parsed = try XCTUnwrap(JSONValue.parse(rulesJson ?? rules))
        try await LayerRules.store(db: db, collectionId: "c1", read: [LayerRules.layerKey(dataLayerId, layerKey): parsed])
        return (db, layer)
    }

    private func stubWithSpecies() -> StubRuleAPI {
        let api = StubRuleAPI()
        api.lists = ["trees": ["Species": "pl1"]]
        api.items["pl1"] = pickList("pl1", title: "Tree species", entries: species, columns: column)
        return api
    }

    private func run(_ db: FieldDatabase, _ layer: LayerRecord, api: RuleListAPI?, _ props: [String: JSONValue], op: String = "create",
                     changed: [String]? = nil) async throws -> DeviceRules.Outcome? {
        await DeviceRules.run(db: db, engine: try engine(), api: api, collectionId: "c1", layer: layer, properties: props,
                              operation: op, changedFields: changed)
    }

    // MARK: sources

    func testRowsAreBuiltLikeTheFrozenConformanceCase() throws {
        // The case's own source, read from the feature cases the app bundles.
        let dir = try XCTUnwrap(Bundle(for: DeviceRulesTests.self).url(forResource: "feature-cases", withExtension: nil))
        let text = try String(contentsOf: dir.appendingPathComponent("rules-lookup-pick-list-columns.json"), encoding: .utf8)
        let doc = try XCTUnwrap(JSONValue.parse(text))
        let expected = try XCTUnwrap(doc["args"]?["sources"]?.arrayValue?.first)
        let item = pickList("pl1", title: "Tree species", entries: species, columns: column)
        XCTAssertEqual(DeviceRules.source(name: "Species", data: try XCTUnwrap(item.data)), expected)
    }

    func testOnlyEnabledCalculationAndCheckRulesRunHere() {
        let all = JSONValue.parse(#"[{"id":"a","kind":"calculate"},{"id":"b","kind":"constraint"},{"id":"c","kind":"link"},{"id":"d","kind":"calculate","enabled":false}]"#)
        XCTAssertEqual(DeviceRules.rulesOf(all).compactMap { $0["id"]?.stringValue }, ["a", "b"])
        XCTAssertTrue(DeviceRules.rulesOf(nil).isEmpty)
    }

    // MARK: cache

    func testTwoLayersUsingOneNameKeepTheirOwnLists() async throws {
        let db = try FieldDatabase()
        let a = RuleListCopy(name: "Species", itemId: "pl1", data: .object(["entries": .array([])]))
        let b = RuleListCopy(name: "Species", itemId: "pl2", data: .object(["entries": .array([.object(["code": .string("x")])])]))
        try await RuleLists.store(db: db, dataLayerId: "dl", layerKey: "trees", copy: a)
        try await RuleLists.store(db: db, dataLayerId: "dl", layerKey: "shrubs", copy: b)
        let trees = await RuleLists.load(db: db, dataLayerId: "dl", layerKey: "trees")
        let shrubs = await RuleLists.load(db: db, dataLayerId: "dl", layerKey: "shrubs")
        XCTAssertEqual(trees.map(\.itemId), ["pl1"])
        XCTAssertEqual(shrubs.map(\.itemId), ["pl2"])
    }

    func testANullFromThePortalRemovesTheCopyAndItStaysGone() async throws {
        let (db, layer) = try await world()
        let api = stubWithSpecies()
        _ = try await run(db, layer, api: api, ["species": .string("QUAG")])
        let kept = await RuleLists.load(db: db, dataLayerId: "dl", layerKey: "trees")
        XCTAssertEqual(kept.count, 1)
        api.lists = ["trees": ["Species": nil]]
        _ = try await run(db, layer, api: api, ["species": .string("QUAG")])
        // A "restart": a fresh read of the same rows, offline.
        let after = await RuleLists.load(db: db, dataLayerId: "dl", layerKey: "trees")
        XCTAssertTrue(after.isEmpty)
        let offline = try await run(db, layer, api: nil, ["species": .string("QUAG")])
        XCTAssertNil(offline?.properties["common_name"])
    }

    func testANameMovedToAnotherListIsReplacedNotAdded() async throws {
        let (db, layer) = try await world()
        let api = stubWithSpecies()
        _ = try await run(db, layer, api: api, ["species": .string("QUAG")])
        api.lists = ["trees": ["Species": "pl2"]]
        api.items["pl2"] = pickList("pl2", title: "Other", entries: #"[{"code":"QUAG","label":"x","values":{"common_name":"Valley oak"}}]"#, columns: column)
        let out = try await run(db, layer, api: api, ["species": .string("QUAG")])
        XCTAssertEqual(out?.properties["common_name"], .string("Valley oak"))
        let kept = await RuleLists.load(db: db, dataLayerId: "dl", layerKey: "trees")
        XCTAssertEqual(kept.map(\.itemId), ["pl2"])
    }

    func testA403Or404OnTheListSkipsTheRuleAndCachesNothing() async throws {
        for error in [PortalError.auth(status: 403, message: "no", code: nil), PortalError.notFound(message: "gone")] {
            let (db, layer) = try await world()
            let api = stubWithSpecies()
            api.itemErrors["pl1"] = error
            let out = try await run(db, layer, api: api, ["species": .string("QUAG")])
            XCTAssertNil(out?.properties["common_name"])
            let kept = await RuleLists.load(db: db, dataLayerId: "dl", layerKey: "trees")
            XCTAssertTrue(kept.isEmpty)
        }
    }

    func testAPoorLinkKeepsTheCopyWeHold() async throws {
        let (db, layer) = try await world()
        let api = stubWithSpecies()
        _ = try await run(db, layer, api: api, ["species": .string("QUAG")])
        api.listsError = URLError(.notConnectedToInternet)
        let out = try await run(db, layer, api: api, ["species": .string("PLRA")])
        XCTAssertEqual(out?.properties["common_name"], .string("Western sycamore"))
    }

    // MARK: save

    func testAFillOnCreateAndATypedValueIsKept() async throws {
        let (db, layer) = try await world()
        let api = stubWithSpecies()
        let filled = try await run(db, layer, api: api, ["species": .string("QUAG")])
        XCTAssertEqual(filled?.properties["common_name"], .string("Coast live oak"))
        XCTAssertEqual(filled?.changed, ["common_name"])
        let typed = try await run(db, layer, api: api, ["species": .string("QUAG"), "common_name": .string("my own")])
        XCTAssertEqual(typed?.properties["common_name"], .string("my own"))
    }

    func testABlockingCheckRefusesWithItsMessage() async throws {
        let (db, layer) = try await world()
        let out = try await run(db, layer, api: stubWithSpecies(), ["species": .string("QUAG"), "dbh": .number(150)])
        XCTAssertEqual(out?.blocked, ["A trunk that wide needs a note."])
        let fine = try await run(db, layer, api: stubWithSpecies(), ["species": .string("QUAG"), "dbh": .number(20)])
        XCTAssertEqual(fine?.blocked, [])
    }

    func testARuleWhoseListIsMissingIsSkippedAndTheSaveGoesOn() async throws {
        let (db, layer) = try await world()
        let api = StubRuleAPI()   // the portal resolves no name
        let out = try await run(db, layer, api: api, ["species": .string("QUAG"), "dbh": .number(20)])
        XCTAssertNil(out?.properties["common_name"])
        XCTAssertEqual(out?.blocked, [])
    }

    func testAnUpdateRunsFromTheChangedFields() async throws {
        let (db, layer) = try await world()
        let out = try await run(db, layer, api: stubWithSpecies(), ["species": .string("PLRA")], op: "update", changed: ["species"])
        XCTAssertEqual(out?.properties["common_name"], .string("Western sycamore"))
    }

    func testALayerWithNoCalculationOrCheckRulesRunsNothing() async throws {
        let (db, layer) = try await world(#"[{"id":"l","kind":"link","field":"park","source":"Parks","keyField":"id"}]"#)
        let out = try await run(db, layer, api: stubWithSpecies(), ["species": .string("QUAG")])
        XCTAssertNil(out)
    }

    // MARK: parity follow-ups

    func testANameThePortalNoLongerListsIsDropped() async throws {
        let (db, layer) = try await world()
        let api = stubWithSpecies()
        api.lists = ["trees": ["Species": "pl1", "Other": "pl1"]]
        _ = try await run(db, layer, api: api, ["species": .string("QUAG")])
        var kept = await RuleLists.load(db: db, dataLayerId: "dl", layerKey: "trees")
        XCTAssertEqual(kept.count, 2)
        api.lists = ["trees": ["species": "pl1"]]
        _ = try await run(db, layer, api: api, ["species": .string("QUAG")])
        kept = await RuleLists.load(db: db, dataLayerId: "dl", layerKey: "trees")
        XCTAssertEqual(kept.map(\.name), ["species"])
        // The layer lost its rules: nothing stays.
        api.lists = [:]
        _ = try await run(db, layer, api: api, ["species": .string("QUAG")])
        kept = await RuleLists.load(db: db, dataLayerId: "dl", layerKey: "trees")
        XCTAssertTrue(kept.isEmpty)
    }

    func testARuleReadingTheParentKeyKnowsItForAnyRecordOfAChildLayer() async throws {
        let rule = #"[{"id":"k","kind":"constraint","trigger":"both","severity":"block","expression":"{{site_gid}} != ''","message":"Needs a site."}]"#
        let (db, layer) = try await world(rule)
        let sublayers = try XCTUnwrap(JSONValue.parse(#"[{"id":"sites","geometryType":"Point"},{"id":"trees","parentFkColumn":"site_gid","parentLayerId":"sites"}]"#)?.arrayValue)
        let links = RelatedLinks.fromDataLayer(dataLayerId: "dl", sublayers: sublayers)
        try await db.upsert(FormRecord(id: RelatedLinks.key("c1"), schemaJson: RelatedLinks.encode(links), requiredEngineVersion: nil, cachedAt: "t"))
        let with = try await run(db, layer, api: nil, ["site_gid": .string("abc")])
        XCTAssertEqual(with?.blocked, [])
        let without = try await run(db, layer, api: nil, ["site_gid": .string("")])
        XCTAssertEqual(without?.blocked, ["Needs a site."])
    }

    func testRemovingTheLastCollectionThatHoldsALayerDropsItsLists() async throws {
        let (db, layer) = try await world()
        try await RuleLists.store(db: db, dataLayerId: "dl", layerKey: "trees",
                                  copy: RuleListCopy(name: "Species", itemId: "pl1", data: .object([:])))
        var other = layer
        other.collectionId = "c2"
        try await db.upsert(CollectionRecord(id: "c2", title: "C2", mapId: "m", dataJson: "{}", downloadedAt: "t", ownerUserId: "u1", portal: "p"))
        try await db.upsert(other)
        try await db.deleteCollection(id: "c1")
        var kept = await RuleLists.load(db: db, dataLayerId: "dl", layerKey: "trees")
        XCTAssertEqual(kept.count, 1, "another collection still holds the layer")
        try await db.deleteCollection(id: "c2")
        kept = await RuleLists.load(db: db, dataLayerId: "dl", layerKey: "trees")
        XCTAssertTrue(kept.isEmpty)
    }

    // MARK: live fill

    func testLiveFillRefillsWhenThePickChangesButNotOverATypedValue() async throws {
        let (db, layer) = try await world()
        let api = stubWithSpecies()
        let made = await LiveFill.create(db: db, engine: try engine(), api: api, collectionId: "c1", layer: layer)
        let live = try XCTUnwrap(made)
        var record: [String: JSONValue] = ["species": .string("QUAG")]
        func apply(_ changes: [(field: String, value: JSONValue?)]) {
            for c in changes { if let v = c.value { record[c.field] = v } else { record.removeValue(forKey: c.field) } }
        }
        apply(await live.changes(record))
        XCTAssertEqual(record["common_name"], .string("Coast live oak"))
        // A new pick refills what the rule wrote.
        record["species"] = .string("PLRA")
        apply(await live.changes(record))
        XCTAssertEqual(record["common_name"], .string("Western sycamore"))
        // A value the person typed over it is kept.
        record["common_name"] = .string("my own")
        record["species"] = .string("QUAG")
        apply(await live.changes(record))
        XCTAssertEqual(record["common_name"], .string("my own"))
    }

    func testLiveFillIsOffWhenThereAreNoCalculationRulesOrNoLists() async throws {
        let (db, layer) = try await world(#"[{"id":"c","kind":"constraint","trigger":"both","expression":"1 = 1","message":"m"}]"#)
        let none = await LiveFill.create(db: db, engine: try engine(), api: stubWithSpecies(), collectionId: "c1", layer: layer)
        XCTAssertNil(none)
        let (db2, layer2) = try await world()
        let noLists = await LiveFill.create(db: db2, engine: try engine(), api: nil, collectionId: "c1", layer: layer2)
        XCTAssertNil(noLists)
    }

    // MARK: warn

    func testACheckSetToWarnComesBackAsAWarningNotABlock() async throws {
        let rule = #"[{"id":"w","kind":"constraint","trigger":"both","severity":"warn","expression":"{{dbh}} < 100","message":"That is a wide trunk."}]"#
        let (db, layer) = try await world(rule)
        let out = try await run(db, layer, api: nil, ["dbh": .number(150)])
        XCTAssertEqual(out?.warnings, ["That is a wide trunk."])
        XCTAssertEqual(out?.blocked, [])
    }

    // MARK: time zone

    func testTheOrgTimeZoneIsKeptPerDataLayerAndUsedOffline() async throws {
        let (db, layer) = try await world()
        let api = stubWithSpecies()
        api.timeZone = "America/Los_Angeles"
        _ = try await run(db, layer, api: api, ["species": .string("QUAG")])
        let kept = await RuleTimeZone.load(db: db, dataLayerId: "dl")
        XCTAssertEqual(kept, "America/Los_Angeles")
        let other = await RuleTimeZone.load(db: db, dataLayerId: "other")
        XCTAssertNil(other)
        // No signal, or a portal that does not say: the last zone stands.
        api.listsError = URLError(.notConnectedToInternet)
        _ = try await run(db, layer, api: api, ["species": .string("QUAG")])
        api.listsError = nil
        api.timeZone = nil
        _ = try await run(db, layer, api: api, ["species": .string("QUAG")])
        let still = await RuleTimeZone.load(db: db, dataLayerId: "dl")
        XCTAssertEqual(still, "America/Los_Angeles")
    }

    func testToday_IsFilledInTheOrgZoneNotUTC() async throws {
        let rule = #"[{"id":"d","kind":"calculate","field":"visited","trigger":"create","expression":"today()","overwrite":"empty"}]"#
        let (db, layer0) = try await world(rule)
        var layer = layer0
        layer.fieldsJson = #"[{"name":"visited","type":"date","label":"visited","nullable":true}]"#
        await RuleTimeZone.store(db: db, dataLayerId: "dl", zone: "Pacific/Kiritimati")
        let a = try await run(db, layer, api: nil, [:])
        await RuleTimeZone.store(db: db, dataLayerId: "dl", zone: "Pacific/Pago_Pago")
        let b = try await run(db, layer, api: nil, [:])
        // The two zones are 25 hours apart: one clock moment never gives the same date in both.
        XCTAssertNotNil(a?.properties["visited"])
        XCTAssertNotEqual(a?.properties["visited"], b?.properties["visited"])
    }

    // MARK: offline

    func testWithNoSignalTheDownloadedListsStillFill() async throws {
        let (db, layer) = try await world()
        let api = stubWithSpecies()
        // The download step keeps the lists.
        await DeviceRules.downloadLists(db: db, api: api, collectionId: "c1", layers: [layer])
        let out = try await run(db, layer, api: nil, ["species": .string("PLRA")])
        XCTAssertEqual(out?.properties["common_name"], .string("Western sycamore"))
    }
}
