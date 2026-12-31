// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class DataTests: XCTestCase {
    // MARK: JSONValue

    func testJSONValueRoundTripsAndSortsKeys() throws {
        let text = #"{"b":[1,2.5,"x",null,true],"a":{"mapId":"m1"}}"#
        let v = try XCTUnwrap(JSONValue.parse(text))
        XCTAssertEqual(v["a"]?["mapId"]?.stringValue, "m1")
        XCTAssertEqual(v.jsonString, #"{"a":{"mapId":"m1"},"b":[1,2.5,"x",null,true]}"#)
        XCTAssertNil(JSONValue.parse("{not json"))
    }

    // MARK: items

    func testHasMapFollowsAndroid() throws {
        func item(_ data: String?) throws -> ItemSummary {
            let body = #"{"id":"i","title":"T","type":"data_collection""# + (data.map { #","data":\#($0)"# } ?? "") + "}"
            return try JSONDecoder().decode(ItemSummary.self, from: Data(body.utf8))
        }
        XCTAssertTrue(try item(nil).hasMap, "unknown data counts as mapped")
        XCTAssertTrue(try item(#"{"mapId":"m"}"#).hasMap)
        XCTAssertFalse(try item(#"{"mapId":""}"#).hasMap)
        XCTAssertFalse(try item(#"{"title":"form first"}"#).hasMap)
        XCTAssertFalse(try item(#"{"mapId":5}"#).hasMap)
    }

    // MARK: database

    private func collection(_ id: String, title: String? = nil, owner: String? = "u1", portal: String? = "https://p/api", downloaded: Bool = true) -> CollectionRecord {
        CollectionRecord(id: id, title: title ?? id, mapId: "m-\(id)", dataJson: #"{"mapId":"m-\#(id)"}"#,
                         downloadedAt: downloaded ? "2026-12-05T00:00:00Z" : nil, ownerUserId: owner, portal: portal)
    }

    func testMigrationsCreateTheAndroidTables() async throws {
        let db = try FieldDatabase()
        let names = try await db.tableNames()
        XCTAssertEqual(names, ["attachment_delete", "blob", "collection", "draft", "feature", "feature_writes", "form", "layer", "offline_package", "queue", "submission", "track", "track_point"])
    }

    func testCollectionsStoreReadAndDeleteWithTheirRows() async throws {
        let db = try FieldDatabase()
        try await db.upsert(collection("b", title: "Beta"))
        try await db.upsert(collection("a", title: "Alpha"))
        var all = try await db.allCollections()
        XCTAssertEqual(all.map(\.id), ["a", "b"], "ordered by title")
        var changed = collection("a", title: "Alpha 2")
        changed.downloadedAt = nil
        try await db.upsert(changed)
        let a = try await db.collection(id: "a")
        XCTAssertEqual(a?.title, "Alpha 2")
        XCTAssertNil(a?.downloadedAt)

        try await db.upsert(LayerRecord(collectionId: "a", dataLayerId: "dl", layerKey: "points", label: "Points", geometryType: "Point",
                                        fieldsJson: "[]", schemaHash: "h", editingPolicy: "open", addable: true, boundFormItemId: nil))
        try await db.upsert(FeatureRecord(collectionId: "a", dataLayerId: "dl", layerKey: "points", globalId: "g1", featureJson: "{}", cachedAt: "t"))
        try await db.upsert(FormRecord(id: "f", schemaJson: "{}", requiredEngineVersion: 3, cachedAt: "t"))
        var layers = try await db.layerCount(collectionId: "a")
        var features = try await db.featureCount(collectionId: "a")
        XCTAssertEqual(layers, 1)
        XCTAssertEqual(features, 1)

        try await db.deleteCollection(id: "a")
        all = try await db.allCollections()
        XCTAssertEqual(all.map(\.id), ["b"])
        layers = try await db.layerCount(collectionId: "a")
        features = try await db.featureCount(collectionId: "a")
        XCTAssertEqual(layers, 0)
        XCTAssertEqual(features, 0)
    }

    func testAccountScopeOwnsOnlyItsOwnCopiesOnItsPortal() {
        let scope = AccountScope(userId: "u1", portal: "https://p/api/")
        XCTAssertEqual(scope.portal, "https://p/api", "the portal key has no trailing slash")
        XCTAssertTrue(scope.ownsCollection(collection("a")))
        XCTAssertFalse(scope.ownsCollection(collection("a", owner: "u2")))
        XCTAssertFalse(scope.ownsCollection(collection("a", portal: "https://other/api")))
        XCTAssertFalse(scope.ownsCollection(collection("a", owner: nil, portal: nil)), "a row from before owners belongs to nobody")
    }

    // MARK: the list

    private struct FakeAPI: CollectionsAPI {
        var result: Result<[ItemSummary], Error>
        func listCollections(limit: Int) async throws -> [ItemSummary] { try result.get() }
    }

    /// Answers the first call, then fails (or is cancelled) on the next ones, like a pull-to-refresh gone wrong.
    private final class FlakyAPI: CollectionsAPI, @unchecked Sendable {
        var results: [Result<[ItemSummary], Error>]
        init(_ results: [Result<[ItemSummary], Error>]) { self.results = results }
        func listCollections(limit: Int) async throws -> [ItemSummary] { try results.removeFirst().get() }
    }

    private func item(_ id: String, _ title: String, data: String? = nil) throws -> ItemSummary {
        let body = #"{"id":"\#(id)","title":"\#(title)","type":"data_collection""# + (data.map { #","data":\#($0)"# } ?? "") + "}"
        return try JSONDecoder().decode(ItemSummary.self, from: Data(body.utf8))
    }

    private func repository(db: FieldDatabase, scope: AccountScope? = AccountScope(userId: "u1", portal: "https://p/api"),
                            api: CollectionsAPI?) -> CollectionsRepository {
        CollectionsRepository(db: db, scope: { scope }, api: { api })
    }

    func testThePortalWinsForTitlesAndTheDeviceKeepsWhatTheServerDropped() async throws {
        let db = try FieldDatabase()
        try await db.upsert(collection("a", title: "Old title"))
        try await db.upsert(collection("gone", title: "Removed on server"))
        try await db.upsert(collection("theirs", owner: "u2"))
        let api = FakeAPI(result: .success([try item("a", "alpha new"), try item("z", "Zulu", data: #"{"mapId":"mz"}"#)]))
        let result = await repository(db: db, api: api).refresh()
        XCTAssertEqual(result.collections.map(\.id), ["a", "gone", "z"].sorted { lhs, rhs in
            let titles = ["a": "alpha new", "gone": "removed on server", "z": "zulu"]
            return titles[lhs]! < titles[rhs]!
        })
        XCTAssertEqual(result.collections.first { $0.id == "a" }?.title, "alpha new")
        XCTAssertEqual(result.collections.first { $0.id == "a" }?.downloaded, true)
        XCTAssertEqual(result.collections.first { $0.id == "z" }?.downloaded, false)
        XCTAssertFalse(result.collections.contains { $0.id == "theirs" }, "another account's copy is not shown")
        XCTAssertFalse(result.offline)
        XCTAssertNil(result.error)
    }

    func testAFailedRefreshShowsTheDeviceCopiesAndSaysSo() async throws {
        let db = try FieldDatabase()
        try await db.upsert(collection("a"))
        let down = FakeAPI(result: .failure(PortalError.server(status: 502, message: "Bad gateway")))
        let result = await repository(db: db, api: down).refresh()
        XCTAssertEqual(result.collections.map(\.id), ["a"])
        XCTAssertTrue(result.offline)
        XCTAssertEqual(result.error, String(localized: "error_server_busy"))

        let none = await repository(db: db, api: nil).refresh()
        XCTAssertEqual(none.error, "Not connected to a portal")
        XCTAssertEqual(none.collections.map(\.id), ["a"])
    }

    func testSignedOutShowsNothingFromTheDevice() async throws {
        let db = try FieldDatabase()
        try await db.upsert(collection("a"))
        let repo = repository(db: db, scope: nil, api: nil)
        let local = await repo.local()
        XCTAssertTrue(local.isEmpty)
    }

    @MainActor
    func testTheListPaintsTheDeviceFirstAndNeverLeavesAnotherAccountsRows() async throws {
        let db = try FieldDatabase()
        try await db.upsert(collection("a"))
        let api = FakeAPI(result: .success([try item("a", "a")]))
        let vm = CollectionsViewModel(repository: repository(db: db, api: api))
        await vm.reload()
        XCTAssertEqual(vm.catalogue.collections.map(\.id), ["a"])
        XCTAssertEqual(vm.collection(id: "a")?.downloaded, true)

        // A different account signs in on the same phone.
        let other = CollectionsViewModel(repository: repository(db: db, scope: AccountScope(userId: "u9", portal: "https://p/api"),
                                                                 api: FakeAPI(result: .failure(PortalError.server(status: 500, message: "x")))))
        await other.reload()
        XCTAssertTrue(other.catalogue.collections.isEmpty)
    }

    @MainActor
    func testACancelledRefreshNeverEmptiesTheListOrShowsAnError() async throws {
        let db = try FieldDatabase()
        // Nothing is downloaded: the list exists only because the portal listed it.
        let api = FlakyAPI([.success([try item("a", "Alpha"), try item("b", "Beta")]),
                            .failure(URLError(.cancelled)),
                            .failure(CancellationError())])
        let vm = CollectionsViewModel(repository: repository(db: db, api: api))
        await vm.reload()
        XCTAssertEqual(vm.catalogue.collections.map(\.id), ["a", "b"])
        await vm.reload()
        XCTAssertEqual(vm.catalogue.collections.map(\.id), ["a", "b"], "URLError.cancelled keeps the list")
        XCTAssertNil(vm.catalogue.error)
        await vm.reload()
        XCTAssertEqual(vm.catalogue.collections.map(\.id), ["a", "b"], "CancellationError keeps the list")
        XCTAssertNil(vm.catalogue.error)
    }

    @MainActor
    func testAFailedRefreshKeepsTheLastGoodListAndTheNextPullRecovers() async throws {
        let db = try FieldDatabase()
        let api = FlakyAPI([.success([try item("a", "Alpha"), try item("b", "Beta")]),
                            .failure(PortalError.server(status: 502, message: "Bad gateway")),
                            .success([try item("a", "Alpha"), try item("b", "Beta"), try item("c", "Gamma")])])
        let vm = CollectionsViewModel(repository: repository(db: db, api: api))
        await vm.reload()
        await vm.reload()
        XCTAssertEqual(vm.catalogue.collections.map(\.id), ["a", "b"], "the last good list stays")
        XCTAssertTrue(vm.catalogue.offline, "and says the portal could not be reached")
        XCTAssertTrue(vm.catalogue.keptLast)
        XCTAssertNil(vm.catalogue.error, "without a raw error")
        await vm.reload()
        XCTAssertEqual(vm.catalogue.collections.map(\.id), ["a", "b", "c"], "retryable without relaunching")
        XCTAssertFalse(vm.catalogue.offline)
    }

    @MainActor
    func testARefusedSignInKeepsTheListButSaysSo() async throws {
        let db = try FieldDatabase()
        let api = FlakyAPI([.success([try item("a", "Alpha")]),
                            .failure(PortalError.auth(status: 401, message: "Unauthorized", code: nil))])
        let vm = CollectionsViewModel(repository: repository(db: db, api: api))
        await vm.reload()
        await vm.reload()
        XCTAssertEqual(vm.catalogue.collections.map(\.id), ["a"])
        XCTAssertTrue(vm.catalogue.authFailed)
        XCTAssertEqual(vm.catalogue.error, String(localized: "error_session_expired"))
        XCTAssertFalse(vm.catalogue.keptLast)
        XCTAssertFalse(vm.catalogue.offline, "not the unreachable-portal notice")
    }

    func testCancellationIsRecognised() {
        XCTAssertTrue(CollectionsRepository.isCancellation(URLError(.cancelled)))
        XCTAssertTrue(CollectionsRepository.isCancellation(CancellationError()))
        XCTAssertTrue(CollectionsRepository.isCancellation(NSError(domain: NSURLErrorDomain, code: NSURLErrorCancelled)))
        XCTAssertFalse(CollectionsRepository.isCancellation(URLError(.notConnectedToInternet)))
    }
}
