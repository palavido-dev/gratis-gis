// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// Scan to find: the matching rules and the lookup over the device's copy, the same cases as Android's `AssetLookupTest`.
final class AssetLookupTests: XCTestCase {
    private func schema(_ json: String) -> [String: JSONValue] { JSONValue.parse(json)!.objectValue! }

    func testBarcodeQuestionsIncludePlainGroupsButNotRepeatingOnes() {
        let form = schema(#"""
            {"questions":[{"id":"tag","type":"barcode"},{"id":"name","type":"text"},
              {"id":"g","type":"group","children":[{"id":"serial","type":"barcode"}]},
              {"id":"r","type":"group","repeat":{"min":0},"children":[{"id":"many","type":"barcode"}]},
              {"id":"r2","type":"group","repeat":false,"children":[{"id":"ok","type":"barcode"}]}]}
            """#)
        XCTAssertEqual(AssetLookup.barcodeQuestionIds(form), ["tag", "serial", "ok"])
    }

    func testACodeMatchesIgnoringCaseSpacesAndTheUpcLeadingZero() {
        XCTAssertTrue(AssetLookup.same(" ab-12 ", "AB-12"))
        XCTAssertTrue(AssetLookup.same("0123456789012", "123456789012"))
        XCTAssertTrue(AssetLookup.same("123456789012", "0123456789012"))
        XCTAssertFalse(AssetLookup.same("0123456789012", "223456789012"))
        XCTAssertFalse(AssetLookup.same("", ""))
        XCTAssertFalse(AssetLookup.same("A1", "A2"))
    }

    func testPropertiesMatchOnAnyBarcodeQuestion() {
        let props: [String: JSONValue] = ["tag": .string("T-9"), "note": .string("X1")]
        XCTAssertTrue(AssetLookup.matches(props, questionIds: ["serial", "tag"], scanned: "t-9"))
        XCTAssertFalse(AssetLookup.matches(props, questionIds: ["serial"], scanned: "X1"), "only barcode questions count")
        XCTAssertFalse(AssetLookup.matches(["tag": .null], questionIds: ["tag"], scanned: "T-9"))
    }

    func testSearchTextDropsAUpcLeadingZeroAndPrefilterRefusesAwkwardCodes() {
        XCTAssertEqual(AssetLookup.searchText("0123456789012"), "123456789012")
        XCTAssertEqual(AssetLookup.searchText("AB-1"), "AB-1")
        XCTAssertTrue(AssetLookup.canPrefilter("AB-1"))
        XCTAssertFalse(AssetLookup.canPrefilter("A\"B"))
        XCTAssertFalse(AssetLookup.canPrefilter("é"))
    }

    func testCenterIsTheMiddleOfAShapesVertices() throws {
        let point = JSONValue.parse(#"{"type":"Point","coordinates":[10,20]}"#)
        XCTAssertEqual(AssetLookup.center(point)?.lat, 20)
        XCTAssertEqual(AssetLookup.center(point)?.lon, 10)
        XCTAssertNil(AssetLookup.center(nil))
    }

    func testLiveResultsReadThePortalsAnswer() {
        let body = Data(#"{"results":[{"id":"g1","properties":{"tag":"T"},"point":[10,20]},{"id":"g2","properties":{"tag":"T"}},{"properties":{}}]}"#.utf8)
        let results = AssetLookup.liveResults(body)
        XCTAssertEqual(results.map(\.globalId), ["g1", "g2"])
        XCTAssertEqual(results[0].feature["geometry"]?["type"]?.stringValue, "Point")
        XCTAssertEqual(results[1].feature["geometry"], JSONValue.null)
        XCTAssertTrue(AssetLookup.liveResults(Data("nope".utf8)).isEmpty)
    }

    // MARK: over the device's copy

    private let scope = AccountScope(userId: "u1", portal: "https://p/api")

    private func store(downloaded: Bool = true) async throws -> FieldDatabase {
        let db = try FieldDatabase()
        try await db.upsert(CollectionRecord(id: "c", title: "C", mapId: "m", dataJson: "{}", downloadedAt: downloaded ? "2026-12-10T00:00:00Z" : nil,
                                             ownerUserId: "u1", portal: "https://p/api"))
        try await db.replaceLayers(collectionId: "c", with: [
            LayerRecord(collectionId: "c", dataLayerId: "dl", layerKey: "pts", label: "Assets", geometryType: "Point", fieldsJson: "[]",
                        schemaHash: "h", editingPolicy: "all-rows", addable: true, boundFormItemId: "f1", syncVersion: nil, syncBboxJson: nil),
            LayerRecord(collectionId: "c", dataLayerId: "dl", layerKey: "plain", label: "No form", geometryType: "Point", fieldsJson: "[]",
                        schemaHash: "h", editingPolicy: "all-rows", addable: true, boundFormItemId: nil, syncVersion: nil, syncBboxJson: nil),
        ])
        try await db.upsert(FormRecord(id: "f1", schemaJson: #"{"questions":[{"id":"tag","type":"barcode"},{"id":"name","type":"text"}]}"#,
                                       requiredEngineVersion: nil, cachedAt: "2026-12-10T00:00:00Z"))
        return db
    }

    private func put(_ db: FieldDatabase, _ id: String, tag: String, name: String = "Valve") async throws {
        let f = #"{"type":"Feature","geometry":{"type":"Point","coordinates":[-80.5,38.9]},"properties":{"tag":"\#(tag)","name":"\#(name)"}}"#
        try await db.insertFeatures([FeatureRecord(collectionId: "c", dataLayerId: "dl", layerKey: "pts", globalId: id, featureJson: f, cachedAt: "1")])
    }

    func testAScanFindsTheFeatureInTheDownloadedCopy() async throws {
        let db = try await store()
        try await put(db, "g1", tag: "T-1")
        try await put(db, "g2", tag: "T-2")
        let r = await AssetLookup.find(db: db, scope: scope, collectionId: "c", scanned: "t-1 ", online: false, search: nil)
        guard case .found(let hits) = r else { return XCTFail("expected a hit, got \(r)") }
        XCTAssertEqual(hits.map(\.globalId), ["g1"])
        XCTAssertEqual(hits[0].title, "Valve")
        XCTAssertEqual(hits[0].lat ?? 0, 38.9, accuracy: 1e-9)
        XCTAssertEqual(hits[0].layerLabel, "Assets")
    }

    func testNothingFoundAndAnotherAccountsCopyIsNotDownloaded() async throws {
        let db = try await store()
        try await put(db, "g1", tag: "T-1")
        let none = await AssetLookup.find(db: db, scope: scope, collectionId: "c", scanned: "ZZZ", online: false, search: nil)
        XCTAssertEqual(none, .notFound)
        let other = await AssetLookup.find(db: db, scope: AccountScope(userId: "u2", portal: "https://p/api"), collectionId: "c", scanned: "T-1", online: false, search: nil)
        XCTAssertEqual(other, .notDownloaded)
        let signedOut = await AssetLookup.find(db: db, scope: nil, collectionId: "c", scanned: "T-1", online: false, search: nil)
        XCTAssertEqual(signedOut, .notDownloaded)
    }

    func testALiveCollectionAsksThePortalAndNeedsASignal() async throws {
        let db = try await store(downloaded: false)
        let body = Data(#"{"results":[{"id":"g9","properties":{"tag":"L-1","name":"Live valve"},"point":[-80.5,38.9]}]}"#.utf8)
        var asked: [String] = []
        let ok: AssetLookup.LiveSearch = { dl, key, code, fields, col in asked.append("\(dl)/\(key) \(code) \(fields) \(col)"); return body }
        let r = await AssetLookup.find(db: db, scope: scope, collectionId: "c", scanned: "L-1", online: true, search: ok)
        guard case .found(let hits) = r else { return XCTFail("expected a hit, got \(r)") }
        XCTAssertEqual(hits.map(\.title), ["Live valve"])
        XCTAssertEqual(asked, ["dl/pts L-1 [\"tag\"] c"], "only the layer with a barcode question is asked")

        let offline = await AssetLookup.find(db: db, scope: scope, collectionId: "c", scanned: "L-1", online: false, search: ok)
        XCTAssertEqual(offline, .notDownloaded)
        let broken: AssetLookup.LiveSearch = { _, _, _, _, _ in throw PortalError.server(status: 502, message: "down") }
        let down = await AssetLookup.find(db: db, scope: scope, collectionId: "c", scanned: "L-1", online: true, search: broken)
        XCTAssertEqual(down, .unavailable)
    }

    private func queued(_ id: String, op: String, props: String?, at: String = "2026-12-10T10:00:00.000Z", geometry: String? = nil) -> QueueRecord {
        QueueRecord(id: "q" + id + op, collectionId: "c", op: op, dataLayerId: "dl", layerKey: "pts", globalId: id, geometryJson: geometry,
                    propertiesJson: props, queuedAt: at, schemaHash: "h", syncStatus: "pending", failureJson: nil,
                    lastAttemptAt: nil, retryCount: nil, ownerUserId: "u1", baseObservationId: nil, conflictCurrentJson: nil,
                    portal: "https://p/api", mayHaveReachedServer: false)
    }

    func testAQueuedDeleteHidesAMatch() async throws {
        let db = try await store()
        try await put(db, "g1", tag: "T-1")
        try await db.saveQueueRow(queued("g1", op: "delete", props: "{}"))
        let r = await AssetLookup.find(db: db, scope: scope, collectionId: "c", scanned: "T-1", online: false, search: nil)
        XCTAssertEqual(r, .notFound)
    }

    func testAQueuedChangeOfTheCodeIsFoundUnderTheNewCodeOnly() async throws {
        let db = try await store()
        try await put(db, "g1", tag: "T-1")
        try await db.saveQueueRow(queued("g1", op: "update", props: #"{"tag":"T-9"}"#))
        let old = await AssetLookup.find(db: db, scope: scope, collectionId: "c", scanned: "T-1", online: false, search: nil)
        XCTAssertEqual(old, .notFound)
        let new = await AssetLookup.find(db: db, scope: scope, collectionId: "c", scanned: "T-9", online: false, search: nil)
        guard case .found(let hits) = new else { return XCTFail("expected a hit, got \(new)") }
        XCTAssertEqual(hits.map(\.globalId), ["g1"])
    }

    func testAFeatureOnlyInTheQueueIsFound() async throws {
        let db = try await store()
        try await db.saveQueueRow(queued("n1", op: "insert", props: #"{"tag":"N-1","name":"Fresh"}"#,
                                         geometry: #"{"type":"Point","coordinates":[-80.1,38.2]}"#))
        let r = await AssetLookup.find(db: db, scope: scope, collectionId: "c", scanned: "n-1", online: false, search: nil)
        guard case .found(let hits) = r else { return XCTFail("expected a hit, got \(r)") }
        XCTAssertEqual(hits.map(\.title), ["Fresh"])
        XCTAssertEqual(hits[0].lat ?? 0, 38.2, accuracy: 1e-9)
    }

    func testTheSqlPrefilterTreatsPercentAndUnderscoreAsPlainText() async throws {
        let db = try await store()
        try await put(db, "g1", tag: "A_1")
        try await put(db, "g2", tag: "AB1")
        let r = await AssetLookup.find(db: db, scope: scope, collectionId: "c", scanned: "A_1", online: false, search: nil)
        guard case .found(let hits) = r else { return XCTFail("expected a hit, got \(r)") }
        XCTAssertEqual(hits.map(\.globalId), ["g1"])
    }
}
