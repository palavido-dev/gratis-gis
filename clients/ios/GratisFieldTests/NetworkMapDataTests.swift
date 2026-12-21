// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// What the network screens read from the saved copy and from the engine's answers: pure, no screen.
final class NetworkMapDataTests: XCTestCase {
    private let header = #"{"header":{"stamp":"s","config":{"kind":"water"}}}"#
    private let pipes = #"{"layer":"pipes","features":[{"id":"p1","geometry":{"type":"LineString","coordinates":[[-80.5,43.4],[-80.4,43.5]]},"properties":{"name":"Main"}},{"id":"p2","geometry":{"type":"LineString","coordinates":[[-80.6,43.3],[-80.5,43.4]]}},{"id":"bad","geometry":{"type":"LineString","coordinates":[]}}]}"#
    private let valves = #"{"layer":"valves","features":[{"id":"v1","geometry":{"type":"Point","coordinates":[-80.45,43.45]},"properties":{"NAME":"V-12"}},{"id":"v2","geometry":{"type":"Point","coordinates":[-80.55,43.35]},"properties":{"NAME":"  "}}]}"#
    private let end = #"{"end":{"features":5}}"#

    private func file(_ lines: [String]) throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("geo-\(UUID().uuidString).ndjson")
        try (lines.joined(separator: "\n") + "\n").write(to: url, atomically: true, encoding: .utf8)
        addTeardownBlock { try? FileManager.default.removeItem(at: url) }
        return url
    }

    func testDrawsPipesAndValvesWithOnlyTheirIds() async throws {
        let g = try await NetworkGeometry.read(url: file([header, pipes, valves, end]), valveLabelField: "NAME")
        guard case .array(let p)? = JSONValue.parse(g.pipes)?["features"] else { return XCTFail("no pipes") }
        XCTAssertEqual(p.count, 2, "a pipe with no coordinates is left out")
        XCTAssertEqual(p[0]["properties"], .object(["id": .string("p1")]))
        guard case .array(let v)? = JSONValue.parse(g.valves)?["features"] else { return XCTFail("no valves") }
        XCTAssertEqual(v.count, 2)
    }

    func testBoundsCoverEverythingDrawnAndValveNamesComeFromTheLabelField() async throws {
        let g = try await NetworkGeometry.read(url: file([header, pipes, valves, end]), valveLabelField: "NAME")
        let b = try XCTUnwrap(g.bounds)
        XCTAssertEqual(b[0], -80.6, accuracy: 1e-9)
        XCTAssertEqual(b[1], 43.3, accuracy: 1e-9)
        XCTAssertEqual(b[2], -80.4, accuracy: 1e-9)
        XCTAssertEqual(b[3], 43.5, accuracy: 1e-9)
        XCTAssertEqual(g.valveLabels, ["v1": "V-12"], "a blank name is not a name")
    }

    func testAnEmptyNetworkHasNoBounds() async throws {
        let g = try await NetworkGeometry.read(url: file([header, end]), valveLabelField: nil)
        XCTAssertNil(g.bounds)
        XCTAssertTrue(g.pipes.contains("\"features\":[]"))
    }

    func testTheRequestCarriesTheTapModeAndReach() {
        let r = traceRequest(mode: .shutOff, lat: 43.4, lon: -80.5, reachMetres: 60.5)
        XCTAssertEqual(r["kind"], .string("isolate"))
        XCTAssertEqual(r["at"]?["point"]?["lon"], .number(-80.5))
        XCTAssertEqual(r["reach"], .number(60.5))
        XCTAssertNil(traceRequest(mode: .connected, lat: 1, lon: 2)["reach"], "no reach unless one is given")
        XCTAssertNil(traceRequest(mode: .shutOff, lat: 1, lon: 2)["brokenValves"], "no stuck valves unless some are marked")
        XCTAssertEqual(traceRequest(mode: .shutOff, lat: 1, lon: 2, brokenValves: ["v1", "v2"])["brokenValves"], .array([.string("v1"), .string("v2")]))
    }

    func testReadsAnIsolationAnswerWithWarningsThatKeepTheirPlace() throws {
        let answer = try XCTUnwrap(JSONValue.parse(#"""
        {"ok":true,"result":{"kind":"isolate","pipeIds":["a","b","c"],"lengthMetres":251.6,
        "valvesToClose":[{"id":"v1","lon":-80.5,"lat":43.4},{"id":"v2","lon":-80.4,"lat":43.5}],
        "alreadyClosed":[],"widenedAcross":[{"id":"v3","lon":1,"lat":2}],"endOfLine":[{"id":"v4","lon":1,"lat":2}],
        "warnings":[{"kind":"ambiguousValve","valveId":"v1","lon":-80.5,"lat":43.4},{"kind":"endOfLineGap","valveId":"v4","otherPipeId":"x","distance":3.5},{"kind":"other","valveId":"v9"}],
        "highlight":{"type":"FeatureCollection","features":[]}}}
        """#))
        guard case .found(let f) = parseTrace(mode: .shutOff, answer: answer) else { return XCTFail("expected an answer") }
        XCTAssertEqual(f.pipeCount, 3)
        XCTAssertEqual(f.lengthMetres, 251.6, accuracy: 1e-9)
        XCTAssertEqual(f.toClose.map(\.id), ["v1", "v2"])
        XCTAssertEqual(f.widenedAcross.map(\.id), ["v3"])
        XCTAssertEqual(f.warnings.count, 2, "an unknown warning kind is left out")
        XCTAssertEqual(f.warnings[0].lon, -80.5)
        XCTAssertEqual(f.warnings[1], .endOfLineGap(valveId: "v4", distance: 3.5, lon: nil, lat: nil))
        XCTAssertEqual(f.valve("v1"), TraceValve(id: "v1", lon: -80.5, lat: 43.4))
        XCTAssertTrue(f.highlight.contains("FeatureCollection"))
        XCTAssertEqual(f.valveName("v1", labels: ["v1": "V-12"], numbers: [:]), "V-12")
    }

    private func found(close: [String], widened: [String] = [], end: [String] = [], closed: [String] = []) -> TraceFound {
        func v(_ ids: [String]) -> [TraceValve] { ids.map { TraceValve(id: $0, lon: 0, lat: 0) } }
        return TraceFound(mode: .shutOff, pipeCount: 0, lengthMetres: 0, toClose: v(close), widenedAcross: v(widened),
                          alreadyClosed: v(closed), endOfLine: v(end), warnings: [], highlight: "{}")
    }

    func testValveNumbersKeepTheirNumberWhenOneIsMarkedStuck() {
        let first = nextValveNumbers([:], found(close: ["a", "b", "c"]))
        XCTAssertEqual(first, ["a": 1, "b": 2, "c": 3])
        // b will not turn: it moves to the widened list and two valves further out take its place.
        let second = nextValveNumbers(first, found(close: ["a", "c", "x", "y"], widened: ["b"]))
        XCTAssertEqual(second, ["a": 1, "b": 2, "c": 3, "x": 4, "y": 5])
        XCTAssertEqual(nextValveNumbers([:], found(close: ["q"])), ["q": 1])
    }

    func testNoPipeNearbyIsItsOwnOutcome() throws {
        let none = try XCTUnwrap(JSONValue.parse(#"{"ok":false,"reason":"noPipeNearby"}"#))
        XCTAssertEqual(parseTrace(mode: .connected, answer: none), .noPipe)
        let other = try XCTUnwrap(JSONValue.parse(#"{"ok":false,"reason":"waterHasNoDirection"}"#))
        XCTAssertEqual(parseTrace(mode: .upstream, answer: other), .failed)
        XCTAssertEqual(parseTrace(mode: .upstream, answer: .array([])), .failed)
    }

    func testCloseValvesBecomePoints() throws {
        let json = NetworkTraceView.closeJson([TraceValve(id: "v1", lon: -80.5, lat: 43.4)])
        guard case .array(let features)? = JSONValue.parse(json)?["features"] else { return XCTFail("no features") }
        XCTAssertEqual(features.count, 1)
        XCTAssertEqual(features[0]["geometry"]?["coordinates"], .array([.number(-80.5), .number(43.4)]))
    }
}
