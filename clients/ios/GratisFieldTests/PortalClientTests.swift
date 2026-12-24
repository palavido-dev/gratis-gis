// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class PortalClientTests: XCTestCase {
    private final class FakeTokens: TokenProviding, @unchecked Sendable {
        var current: String? = "old"
        var next: String? = "new"
        var refreshes = 0
        func accessToken() async -> String? { current }
        func refreshAccessToken() async -> String? { refreshes += 1; current = next; return next }
    }

    private let items = #"[{"id":"a","title":"A","type":"data_collection","data":{"mapId":"m"}},{"id":"b","title":"B","type":"data_collection","data":{"x":1}},{"id":"c","title":"C","type":"data_collection","data":{"entry":"form","targets":[{"dataLayerId":"d1","layerKey":"t"}]}}]"#

    func testListCollectionsSendsTheBearerAndDropsCollectionsWithNeitherMapNorTargets() async throws {
        var seen: [URLRequest] = []
        let session = StubURLProtocol.makeSession { req in
            seen.append(req)
            return StubURLProtocol.Reply(status: 200, body: Data(self.items.utf8))
        }
        let client = PortalClient(apiBaseUrl: "https://p.example.org/api/", tokens: FakeTokens(), session: session)
        let list = try await client.listCollections()
        XCTAssertEqual(list.map(\.id), ["a", "c"], "a collection with no map and no targets is left out; a form-first one with targets is kept")
        let req = try XCTUnwrap(seen.first)
        XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer old")
        let comps = URLComponents(url: req.url!, resolvingAgainstBaseURL: false)!
        XCTAssertEqual(comps.path, "/api/items")
        XCTAssertEqual(Set(comps.queryItems ?? []), [URLQueryItem(name: "type", value: "data_collection"),
                                                      URLQueryItem(name: "full", value: "1"),
                                                      URLQueryItem(name: "limit", value: "100"),
                                                      URLQueryItem(name: "offset", value: "0")])
    }

    /// A portal with `total` collections that answers `limit` and `offset` and sends `X-Total-Count`, as the real one does.
    private func pagedPortal(total: Int, countHeader: Bool = true, honourOffset: Bool = true, seen: @escaping (URLRequest) -> Void = { _ in }) -> PortalClient {
        let session = StubURLProtocol.makeSession { req in
            seen(req)
            let q = URLComponents(url: req.url!, resolvingAgainstBaseURL: false)!.queryItems ?? []
            let limit = Int(q.first { $0.name == "limit" }?.value ?? "") ?? 0
            let offset = honourOffset ? Int(q.first { $0.name == "offset" }?.value ?? "") ?? 0 : 0
            let n = max(0, min(limit, total - offset))
            let rows = (0..<n).map { #"{"id":"c\#(offset + $0)","title":"C","type":"data_collection","data":{"mapId":"m"}}"# }
            return StubURLProtocol.Reply(status: 200, body: Data(("[" + rows.joined(separator: ",") + "]").utf8),
                                         headers: countHeader ? ["X-Total-Count": String(total)] : [:])
        }
        return PortalClient(apiBaseUrl: "https://p.example.org/api/", tokens: FakeTokens(), session: session)
    }

    func testAListOfThreeHundredFiftyCollectionsIsReadToTheEnd() async throws {
        var asked: [URLRequest] = []
        let answer = try await pagedPortal(total: 350) { asked.append($0) }.listCollectionsPaged()
        XCTAssertEqual(answer.items.count, 350)
        XCTAssertEqual(Set(answer.items.map(\.id)).count, 350)
        XCTAssertTrue(answer.complete)
        XCTAssertEqual(asked.count, 4)
        XCTAssertTrue(asked[1].url!.absoluteString.hasSuffix("limit=100&offset=100"), "\(asked[1].url!)")
    }

    func testAListThatEndsOnAFullPageIsStillReadToTheEnd() async throws {
        let answer = try await pagedPortal(total: 200).listCollectionsPaged()
        XCTAssertEqual(answer.items.count, 200)
        XCTAssertTrue(answer.complete)
    }

    func testAnOlderPortalWithNoCountStillEndsOnTheShortPage() async throws {
        let answer = try await pagedPortal(total: 250, countHeader: false).listCollectionsPaged()
        XCTAssertEqual(answer.items.count, 250)
        XCTAssertTrue(answer.complete)
    }

    func testAPortalThatIgnoresOffsetIsNeverTakenForWhole() async throws {
        let answer = try await pagedPortal(total: 350, honourOffset: false).listCollectionsPaged()
        XCTAssertEqual(answer.items.count, 100)
        XCTAssertFalse(answer.complete)
    }

    func testAListThatCameUpShortOfTheCountIsNotWhole() async throws {
        // The portal says 120 but only ever sends 100 (rows moved while the pages were read, twice).
        let session = StubURLProtocol.makeSession { req in
            let q = URLComponents(url: req.url!, resolvingAgainstBaseURL: false)!.queryItems ?? []
            let offset = Int(q.first { $0.name == "offset" }?.value ?? "") ?? 0
            let rows = offset == 0 ? (0..<100).map { #"{"id":"c\#($0)","title":"C","type":"data_collection","data":{"mapId":"m"}}"# } : []
            return StubURLProtocol.Reply(status: 200, body: Data(("[" + rows.joined(separator: ",") + "]").utf8), headers: ["X-Total-Count": "120"])
        }
        let client = PortalClient(apiBaseUrl: "https://p.example.org/api/", tokens: FakeTokens(), session: session)
        let answer = try await client.listCollectionsPaged()
        XCTAssertFalse(answer.complete)
    }

    func testACollectionUnsharedBetweenPageOneAndPageTwoIsNeverTakenForWhole() async throws {
        // 300 collections; one is unshared after page 1, so the count drops to 299 and every later row moves up one.
        // Page 2 then skips an old row and the read still ends on 299 rows, which only the changed count gives away.
        var asked = 0
        let session = StubURLProtocol.makeSession { req in
            asked += 1
            let q = URLComponents(url: req.url!, resolvingAgainstBaseURL: false)!.queryItems ?? []
            let offset = Int(q.first { $0.name == "offset" }?.value ?? "") ?? 0
            let total = offset == 0 ? 300 : 299
            let n = max(0, min(100, total - offset))
            let rows = (0..<n).map { #"{"id":"c\#(offset + $0)","title":"C","type":"data_collection","data":{"mapId":"m"}}"# }
            return StubURLProtocol.Reply(status: 200, body: Data(("[" + rows.joined(separator: ",") + "]").utf8), headers: ["X-Total-Count": String(total)])
        }
        let client = PortalClient(apiBaseUrl: "https://p.example.org/api/", tokens: FakeTokens(), session: session)
        let answer = try await client.listCollectionsPaged()
        XCTAssertFalse(answer.complete)
        XCTAssertTrue((4...12).contains(asked), "it should read again a limited number of times, not \(asked)")
    }

    func testAnItemIsGoneOnlyOnA404Or403() async throws {
        func gone(_ status: Int) async -> Bool {
            let session = StubURLProtocol.makeSession { _ in StubURLProtocol.Reply(status: status, body: Data(#"{"message":"x"}"#.utf8)) }
            return await PortalClient(apiBaseUrl: "https://p.example.org/api/", tokens: FakeTokens(), session: session).itemIsGone(id: "n1")
        }
        let notFound = await gone(404), forbidden = await gone(403), unauthorized = await gone(401), failed = await gone(500), busy = await gone(503)
        XCTAssertTrue(notFound)
        XCTAssertTrue(forbidden)
        XCTAssertFalse(unauthorized)
        XCTAssertFalse(failed)
        XCTAssertFalse(busy)
        let session = StubURLProtocol.makeSession { _ in StubURLProtocol.Reply(status: 200, body: Data(#"{"id":"n1","title":"N","type":"network"}"#.utf8)) }
        let present = await PortalClient(apiBaseUrl: "https://p.example.org/api/", tokens: FakeTokens(), session: session).itemIsGone(id: "n1")
        XCTAssertFalse(present)
    }

    func testAPageThatFailsFailsTheWholeRead() async throws {
        let session = StubURLProtocol.makeSession { req in
            let q = URLComponents(url: req.url!, resolvingAgainstBaseURL: false)!.queryItems ?? []
            guard q.first(where: { $0.name == "offset" })?.value == "0" else { return StubURLProtocol.Reply(status: 500, body: Data(#"{"message":"down"}"#.utf8)) }
            let rows = (0..<100).map { #"{"id":"c\#($0)","title":"C","type":"data_collection","data":{"mapId":"m"}}"# }
            return StubURLProtocol.Reply(status: 200, body: Data(("[" + rows.joined(separator: ",") + "]").utf8))
        }
        let client = PortalClient(apiBaseUrl: "https://p.example.org/api/", tokens: FakeTokens(), session: session)
        do { _ = try await client.listCollectionsPaged(); XCTFail("a failed page must not hand back the pages before it") } catch {}
    }

    func testLayerGeoJsonPageAsksWithKeysetParametersAndNamesTheCollection() async throws {
        var seen: [URLRequest] = []
        let session = StubURLProtocol.makeSession { req in
            seen.append(req)
            return StubURLProtocol.Reply(status: 200, body: Data(#"{"features":[]}"#.utf8))
        }
        let client = PortalClient(apiBaseUrl: "https://p.example.org/api", tokens: FakeTokens(), session: session)
        _ = try await client.getLayerGeoJson(dataLayerId: "dl 1", layerKey: "pts/a", bbox: [1, 2, 3.5, 4], limit: 5000,
                                             cursor: "c1", at: "T0", dataCollectionId: "col1")
        let req = try XCTUnwrap(seen.first)
        XCTAssertEqual(req.value(forHTTPHeaderField: "x-data-collection-id"), "col1")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer old")
        XCTAssertEqual(req.url?.absoluteString.contains("/items/dl%201/layers/pts%2Fa/geojson?"), true)
        let comps = URLComponents(url: req.url!, resolvingAgainstBaseURL: false)!
        XCTAssertEqual(Set(comps.queryItems ?? []), [URLQueryItem(name: "bbox", value: "1.0,2.0,3.5,4.0"), URLQueryItem(name: "limit", value: "5000"),
                                                      URLQueryItem(name: "cursor", value: "c1"), URLQueryItem(name: "at", value: "T0")])
    }

    func testLayerHeadReadsTheCursorFromACheapDelta() async throws {
        var seen: [URLRequest] = []
        let session = StubURLProtocol.makeSession { req in
            seen.append(req)
            return StubURLProtocol.Reply(status: 200, body: Data(#"{"syncVersion":42,"changes":[],"truncated":false,"clipFingerprint":"abc123"}"#.utf8))
        }
        let client = PortalClient(apiBaseUrl: "https://p.example.org/api", tokens: FakeTokens(), session: session)
        let head = try await client.layerHeadVersion(dataLayerId: "dl", layerKey: "pts")
        XCTAssertEqual(head, LayerHead(syncVersion: 42, clipFingerprint: "abc123"))
        let comps = URLComponents(url: try XCTUnwrap(seen.first?.url), resolvingAgainstBaseURL: false)!
        XCTAssertEqual(comps.path, "/api/items/dl/layers/pts/delta")
        XCTAssertEqual(Set(comps.queryItems ?? []), [URLQueryItem(name: "since", value: "0"), URLQueryItem(name: "limit", value: "1")])
    }

    func testA401RefreshesOnceAndRetries() async throws {
        let tokens = FakeTokens()
        var auths: [String] = []
        let session = StubURLProtocol.makeSession { req in
            auths.append(req.value(forHTTPHeaderField: "Authorization") ?? "")
            return req.value(forHTTPHeaderField: "Authorization") == "Bearer new"
                ? StubURLProtocol.Reply(status: 200, body: Data(self.items.utf8))
                : .json(["message": "expired"], status: 401)
        }
        let client = PortalClient(apiBaseUrl: "https://p/api", tokens: tokens, session: session)
        let list = try await client.listCollections()
        XCTAssertEqual(list.count, 2, "the map one and the form-first one")
        XCTAssertEqual(auths, ["Bearer old", "Bearer new"])
        XCTAssertEqual(tokens.refreshes, 1)
    }

    func testARefusalThatPersistsIsAnAuthError() async throws {
        let tokens = FakeTokens()
        let session = StubURLProtocol.makeSession { _ in .json(["message": "nope", "code": "org_read_only"], status: 403) }
        let client = PortalClient(apiBaseUrl: "https://p/api", tokens: tokens, session: session)
        do { _ = try await client.listCollections(); XCTFail() } catch {
            XCTAssertEqual(error as? PortalError, .auth(status: 403, message: "nope", code: "org_read_only"))
        }
        XCTAssertEqual(tokens.refreshes, 0, "only a 401 refreshes")

        let stuck = FakeTokens()
        stuck.next = "old"
        let s401 = StubURLProtocol.makeSession { _ in .json(["message": ["a", "b"]], status: 401) }
        do { _ = try await PortalClient(apiBaseUrl: "https://p/api", tokens: stuck, session: s401).listCollections(); XCTFail() } catch {
            XCTAssertEqual(error as? PortalError, .auth(status: 401, message: "a; b", code: nil))
        }
        XCTAssertEqual(stuck.refreshes, 1, "no retry when the refresh gave the same token back")
    }

    func testPathSegmentsAndApiHost() {
        XCTAssertEqual(PortalClient.pathSegment("a/b c"), "a%2Fb%20c")
        let client = PortalClient(apiBaseUrl: "https://p.example.org:8443/api", tokens: FakeTokens())
        XCTAssertTrue(client.isApiUrl(URL(string: "https://p.example.org:8443/api/items")!))
        XCTAssertFalse(client.isApiUrl(URL(string: "https://p.example.org:8443/apix")!))
        XCTAssertFalse(client.isApiUrl(URL(string: "https://storage.example.org/api/items")!), "the storage host never gets the token")
        XCTAssertFalse(client.isApiUrl(URL(string: "http://p.example.org:8443/api/items")!))
    }
}
