// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// The network tracing pieces that need no screen: the portal calls, the loader that keeps a copy on the phone, and
/// the engine's `network.*` functions in JavaScriptCore.
final class NetworkTests: XCTestCase {
    private final class Tokens: TokenProviding, @unchecked Sendable {
        func accessToken() async -> String? { "tok" }
        func refreshAccessToken() async -> String? { nil }
    }

    private func client(_ handler: @escaping (URLRequest) -> StubURLProtocol.Reply) -> PortalClient {
        PortalClient(apiBaseUrl: "https://p.example.org/api", tokens: Tokens(), session: StubURLProtocol.makeSession(handler))
    }

    private func reply(_ text: String, etag: String? = "\"v1\"", status: Int = 200) -> StubURLProtocol.Reply {
        StubURLProtocol.Reply(status: status, body: Data(text.utf8), headers: etag.map { ["ETag": $0] } ?? [:])
    }

    private let header = #"{"header":{"stamp":"s","config":{"kind":"water","links":[]},"labelFields":{"valves":"NAME"},"dismissed":["end:p1:0"]}}"#
    private let pipes = #"{"layer":"pipes","features":[{"id":"p1"},{"id":"p2"}]}"#
    private let end = #"{"end":{"features":2}}"#

    // MARK: portal calls

    func testAnOlderPortalThatIgnoresTheNetworkTypeListsNoNetworks() async throws {
        var seen: [URLRequest] = []
        let c = client { req in
            seen.append(req)
            return StubURLProtocol.Reply(status: 200, body: Data(#"[{"id":"a","title":"A","type":"map"},{"id":"b","title":"Mains","type":"network"}]"#.utf8))
        }
        let list = try await c.listNetworks()
        XCTAssertEqual(list.items.map(\.id), ["b"])
        XCTAssertTrue(list.whole)
        let comps = URLComponents(url: try XCTUnwrap(seen.first?.url), resolvingAgainstBaseURL: false)
        XCTAssertEqual(Set(comps?.queryItems ?? []), [URLQueryItem(name: "type", value: "network"), URLQueryItem(name: "limit", value: "100"), URLQueryItem(name: "offset", value: "0")])
    }

    func testAPackageStreamsItsLinesAndEndsDoneWithItsVersion() async throws {
        let c = client { _ in self.reply([self.header, self.pipes, self.end].joined(separator: "\n") + "\n") }
        var lines: [String] = []
        let r = try await c.streamNetworkPackage(id: "n1", max: 150_000, etag: nil) { lines.append($0) }
        XCTAssertEqual(lines.count, 3)
        XCTAssertEqual(r, .done(etag: "\"v1\""))
    }

    func testAPackageThatHasNotChangedIsNotModified() async throws {
        var sent: String?
        let c = client { req in
            sent = req.value(forHTTPHeaderField: "If-None-Match")
            return StubURLProtocol.Reply(status: 304)
        }
        let r = try await c.streamNetworkPackage(id: "n1", max: 10, etag: "\"v1\"") { _ in XCTFail("no lines expected") }
        XCTAssertEqual(sent, "\"v1\"")
        XCTAssertEqual(r, .notModified)
    }

    func testAPackageOverTheCapAndAStreamCutShortAreNeverDone() async throws {
        let big = client { _ in self.reply(self.header + "\n" + #"{"tooLarge":{"limit":10}}"# + "\n") }
        let a = try await big.streamNetworkPackage(id: "n1", max: 10, etag: nil) { _ in }
        XCTAssertEqual(a, .tooLarge(limit: 10))
        let cut = client { _ in self.reply(self.header + "\n" + self.pipes + "\n") }
        let b = try await cut.streamNetworkPackage(id: "n1", max: 10, etag: nil) { _ in }
        XCTAssertEqual(b, .incomplete)
    }

    // MARK: the loader

    private final class Sink: NetworkSink, @unchecked Sendable {
        var calls: [String] = []
        func begin(key: String, config: JSONValue) async throws { calls.append("begin:\(key)") }
        func add(key: String, layer: String, features: [JSONValue]) async throws { calls.append("add:\(layer):\(features.count)") }
        func finish(key: String) async throws { calls.append("finish:\(key)") }
        func unload(key: String) async throws { calls.append("unload:\(key)") }
    }

    private func tempDir() -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("networks-\(UUID().uuidString)")
        addTeardownBlock { try? FileManager.default.removeItem(at: url) }
        return url
    }

    private func good(etag: String = "\"v1\"") -> NetworkPackageLoader.Download {
        { _, _, onLine in
            for line in [self.header, self.pipes, self.end] { try await onLine(line) }
            return .done(etag: etag)
        }
    }

    func testADownloadIsKeptAndLoadedOnce() async throws {
        let dir = tempDir()
        let sink = Sink()
        let loader = NetworkPackageLoader(directory: dir, sink: sink, download: good())
        let r = try await loader.refresh("n1")
        guard case .ready(let info, let fromCache) = r else { return XCTFail("expected ready, got \(r)") }
        XCTAssertFalse(fromCache)
        XCTAssertEqual(info, NetworkInfo(kind: "water", pipeLabelField: nil, valveLabelField: "NAME", dismissed: ["end:p1:0"]))
        XCTAssertEqual(sink.calls, ["begin:n1", "add:pipes:2", "finish:n1"])
        let again = await loader.loadFromCopy("n1")
        XCTAssertEqual(again, .ready(info, fromCache: true))
        XCTAssertEqual(sink.calls.count, 3, "the same copy is not replayed into the engine twice")
        let hasCopy = await loader.hasCopy("n1")
        XCTAssertTrue(hasCopy)
    }

    func testADroppedDownloadLeavesTheCopyAndFallsBackToIt() async throws {
        let dir = tempDir()
        let sink = Sink()
        let first = NetworkPackageLoader(directory: dir, sink: sink, download: good())
        _ = try await first.refresh("n1")
        let failing = NetworkPackageLoader(directory: dir, sink: sink) { _, _, onLine in
            try await onLine(self.header)
            throw URLError(.networkConnectionLost)
        }
        let r = try await failing.refresh("n1")
        guard case .ready(_, let fromCache) = r else { return XCTFail("expected the saved copy, got \(r)") }
        XCTAssertTrue(fromCache)
        let ids = await failing.savedIds()
        XCTAssertEqual(ids, ["n1"])
    }

    func testNoCopyAndNoConnectionIsUnavailable() async throws {
        let loader = NetworkPackageLoader(directory: tempDir(), sink: Sink()) { _, _, _ in throw URLError(.notConnectedToInternet) }
        let r = try await loader.refresh("n1")
        XCTAssertEqual(r, .unavailable)
    }

    func testAnExpiredSignInKeepsTheCopyButAForbiddenOneRemovesIt() async throws {
        let dir = tempDir()
        let sink = Sink()
        _ = try await NetworkPackageLoader(directory: dir, sink: sink, download: good()).refresh("n1")
        let expired = NetworkPackageLoader(directory: dir, sink: sink) { _, _, _ in throw PortalError.auth(status: 401, message: "", code: nil) }
        let kept = try await expired.refresh("n1")
        guard case .ready = kept else { return XCTFail("a 401 keeps and uses the copy, got \(kept)") }
        let forbidden = NetworkPackageLoader(directory: dir, sink: sink) { _, _, _ in throw PortalError.auth(status: 403, message: "", code: nil) }
        let gone = try await forbidden.refresh("n1")
        XCTAssertEqual(gone, .noAccess)
        let left = await forbidden.savedIds()
        XCTAssertEqual(left, [])
    }

    func testASignInThatExpiredWithNoCopyAsksToSignIn() async throws {
        let loader = NetworkPackageLoader(directory: tempDir(), sink: Sink()) { _, _, _ in throw PortalError.auth(status: 401, message: "", code: nil) }
        let r = try await loader.refresh("n1")
        XCTAssertEqual(r, .signIn)
    }

    func testANetworkOverTheCapForgetsItsStaleCopy() async throws {
        let dir = tempDir()
        let sink = Sink()
        _ = try await NetworkPackageLoader(directory: dir, sink: sink, download: good()).refresh("n1")
        let big = NetworkPackageLoader(directory: dir, sink: sink) { _, _, _ in .tooLarge(limit: 150_000) }
        let r = try await big.refresh("n1")
        XCTAssertEqual(r, .tooLarge(limit: 150_000))
        let left = await big.savedIds()
        XCTAssertEqual(left, [])
    }

    func testTwoLoadsNeverInterleaveOnTheEngine() async throws {
        let sink = Sink()
        let slow: NetworkPackageLoader.Download = { _, _, onLine in
            for line in [self.header, self.pipes, self.end] {
                try await onLine(line)
                await Task.yield()
            }
            return .done(etag: "\"v\"")
        }
        let loader = NetworkPackageLoader(directory: tempDir(), sink: sink, download: slow)
        async let a = loader.refresh("a")
        async let b = loader.refresh("b")
        _ = try await (a, b)
        let aFirst = ["begin:a", "add:pipes:2", "finish:a", "begin:b", "add:pipes:2", "finish:b"]
        let bFirst = ["begin:b", "add:pipes:2", "finish:b", "begin:a", "add:pipes:2", "finish:a"]
        XCTAssertTrue(sink.calls == aFirst || sink.calls == bFirst, "calls interleaved: \(sink.calls)")
    }

    private let separatorLine = "{\"layer\":\"pipes\",\"features\":[{\"id\":\"p1\",\"properties\":{\"n\":\"a\u{2028}b\u{2029}c\u{85}d\"}}]}"

    func testALabelWithALineSeparatorDoesNotSplitALine() async throws {
        let c = client { _ in self.reply([self.header, self.separatorLine, self.end].joined(separator: "\n") + "\n") }
        var lines: [String] = []
        let r = try await c.streamNetworkPackage(id: "n1", max: 10, etag: nil) { lines.append($0) }
        XCTAssertEqual(lines, [header, separatorLine, end])
        XCTAssertEqual(r, .done(etag: "\"v1\""))
    }

    func testASavedCopyWithALineSeparatorReplaysWhole() async throws {
        let sink = Sink()
        let loader = NetworkPackageLoader(directory: tempDir(), sink: sink) { _, _, onLine in
            for line in [self.header, self.separatorLine, self.end] { try await onLine(line) }
            return .done(etag: "\"v1\"")
        }
        let r = try await loader.refresh("n1")
        guard case .ready = r else { return XCTFail("expected ready, got \(r)") }
        XCTAssertEqual(sink.calls, ["begin:n1", "add:pipes:1", "finish:n1"])
    }

    // MARK: the engine

    /// A small water grid, 4 x 4 nodes 100 m apart with a valve in the middle of every east-west pipe.
    private func grid() -> (pipes: [JSONValue], valves: [JSONValue], at: JSONValue) {
        let lon0 = -80.5, lat0 = 43.45, d = 0.001
        func line(_ id: String, _ a: (Double, Double), _ b: (Double, Double)) -> JSONValue {
            .object(["id": .string(id),
                     "geometry": .object(["type": .string("LineString"),
                                          "coordinates": .array([.array([.number(a.0), .number(a.1)]), .array([.number(b.0), .number(b.1)])])]),
                     "properties": .object([:])])
        }
        var pipes: [JSONValue] = []
        var valves: [JSONValue] = []
        var n = 0
        for i in 0..<4 {
            for j in 0..<4 {
                let x = lon0 + Double(i) * d, y = lat0 + Double(j) * d
                if i < 3 {
                    pipes.append(line("p\(n)", (x, y), (x + d, y))); n += 1
                    valves.append(.object(["id": .string("v\(valves.count)"),
                                           "geometry": .object(["type": .string("Point"), "coordinates": .array([.number(x + d / 2), .number(y)])]),
                                           "properties": .object([:])]))
                }
                if j < 3 { pipes.append(line("p\(n)", (x, y), (x, y + d))); n += 1 }
            }
        }
        let at: JSONValue = .object(["point": .object(["lon": .number(lon0 + 1.5 * d), "lat": .number(lat0 + d)])])
        return (pipes, valves, at)
    }

    func testTheEngineLoadsAGridAndSaysWhichValvesToClose() async throws {
        let engine = try NetworkEngine.load(from: Bundle(for: FieldEngine.self))
        let g = grid()
        try await engine.begin(key: "a", config: .object(["kind": .string("water")]))
        try await engine.add(key: "a", layer: "pipes", features: g.pipes)
        try await engine.add(key: "a", layer: "valves", features: g.valves)
        try await engine.finish(key: "a")
        let answer = try await engine.trace(key: "a", request: .object(["kind": .string("isolate"), "at": g.at]))
        XCTAssertEqual(answer["ok"], .bool(true))
        guard case .array(let toClose)? = answer["result"]?["valvesToClose"] else { return XCTFail("no valves list in \(answer)") }
        XCTAssertGreaterThan(toClose.count, 0)
        try await engine.unload(key: "a")
        let after = try? await engine.trace(key: "a", request: .object(["kind": .string("connected"), "at": g.at]))
        XCTAssertNil(after, "a trace on an unloaded network is refused")
    }
}
