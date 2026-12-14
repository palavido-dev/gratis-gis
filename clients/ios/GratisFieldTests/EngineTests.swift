// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// The form conformance cases (`packages/form-schema/conformance/cases`) run
/// through the engine bundle in JavaScriptCore. The web suite checks the
/// TypeScript against these files and the Android emulator job checks QuickJS.
/// This is the third engine: two JavaScript engines giving different answers
/// for one form is a field crew seeing a different form than the office designed.
final class EngineTests: XCTestCase {
    private func engine() throws -> FieldEngine {
        try FieldEngine.load(from: Bundle(for: FieldEngine.self))
    }

    private func ok(_ r: EngineResult, _ what: String) throws -> Any {
        switch r {
        case .ok(let v): return v
        case .failure(let code, let message):
            XCTFail("\(what) failed: \(code) \(message)")
            throw NSError(domain: "engine", code: 1)
        }
    }

    private func json(_ obj: Any) throws -> String {
        String(data: try JSONSerialization.data(withJSONObject: obj, options: [.fragmentsAllowed]), encoding: .utf8)!
    }

    /// The same value written one way (sorted keys), so two answers compare as JSON does: 1 and 1.0 are the same number,
    /// but true is not 1, which `NSObject.isEqual` would call equal.
    private func canonical(_ value: Any) -> String {
        guard JSONSerialization.isValidJSONObject(value) || value is NSNull || value is String || value is NSNumber,
              let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .fragmentsAllowed]) else { return "?\(value)" }
        return String(data: data, encoding: .utf8) ?? "?"
    }

    private func sortingUnknownFields(_ value: Any) -> Any {
        guard var o = value as? [String: Any], let list = o["unknownFields"] as? [String] else { return value }
        o["unknownFields"] = list.sorted()
        return o
    }

    func testEngineReportsItself() throws {
        let e = try engine()
        XCTAssertGreaterThanOrEqual(e.info.engineVersion, 1)
        XCTAssertTrue(e.info.functions.contains("form.validate"))
        XCTAssertEqual(e.info.sha256.count, 64)
    }

    func testBadArgumentIsDataNotACrash() throws {
        let r = try engine().callBlocking("form.validate", "{not json")
        if case .ok = r { XCTFail("expected a failure envelope") }
    }

    func testEveryCaseGivesTheRecordedAnswers() throws {
        let e = try engine()
        let testBundle = Bundle(for: EngineTests.self)
        let dir = try XCTUnwrap(testBundle.url(forResource: "cases", withExtension: nil), "cases folder not in test bundle")
        let files = try FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "json" }.sorted { $0.lastPathComponent < $1.lastPathComponent }
        XCTAssertGreaterThanOrEqual(files.count, 20)

        var failures: [String] = []
        for file in files {
            let c = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
            let args = try json(["form": c["form"]!, "response": c["response"]!])
            let state = try XCTUnwrap(ok(e.callBlocking("form.state", args), "form.state") as? [String: Any])
            let calculated = try ok(e.callBlocking("form.applyCalculations", args), "form.applyCalculations")
            let validation = try XCTUnwrap(ok(e.callBlocking("form.validate", args), "form.validate") as? [String: Any])

            var visible: [String: Any] = [:], required: [String: Any] = [:]
            for q in (state["questions"] as? [[String: Any]]) ?? [] {
                let path = q["path"] as! String
                visible[path] = q["visible"]
                required[path] = q["required"]
            }
            let violations: [[String: Any]] = ((validation["errors"] as? [[String: Any]]) ?? []).map {
                ["questionId": $0["questionId"] ?? NSNull(), "message": $0["message"] ?? NSNull()]
            }
            let actual: [String: Any] = [
                "visible": visible, "required": required,
                "calculated": calculated, "violations": violations,
            ]
            let expected = c["expected"] as! [String: Any]
            for key in ["visible", "required", "calculated", "violations"] {
                if canonical(expected[key] as Any) != canonical(actual[key] as Any) {
                    failures.append("\(file.lastPathComponent): \(key) differs\n  expected \((try? json(expected[key] as Any)) ?? "?")\n  actual   \((try? json(actual[key] as Any)) ?? "?")")
                }
            }
        }
        XCTAssertTrue(failures.isEmpty, "\(failures.count) difference(s) in \(files.count) cases:\n" + failures.joined(separator: "\n"))
    }

    /// `feature.validate` cases: a layer's fields and attributes in, the accepted or refused answer, the violations and the
    /// coerced values out. Text to number, text to boolean, dates, domains and string length (UTF-16 units, so three
    /// emoji count as six) are where JavaScriptCore could differ from the server's V8.
    func testEveryFeatureCaseGivesTheRecordedAnswer() throws {
        let e = try engine()
        let dir = try XCTUnwrap(Bundle(for: EngineTests.self).url(forResource: "feature-cases", withExtension: nil), "feature-cases folder not in test bundle")
        let files = try FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "json" }.sorted { $0.lastPathComponent < $1.lastPathComponent }
        XCTAssertGreaterThanOrEqual(files.count, 8)

        var failures: [String] = []
        for file in files {
            let c = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
            // A case may name its own function and arguments ("call", "args"), as the layer rules cases do.
            let callName = (c["call"] as? String) ?? "feature.validate"
            var args: [String: Any] = ["fields": c["fields"] as Any, "properties": c["properties"] as Any]
            if let options = c["options"] { args["options"] = options }
            if let own = c["args"] as? [String: Any] { args = own }
            let actual = try ok(e.callBlocking(callName, json(args)), "\(callName) (\(file.lastPathComponent))")
            let expected = try XCTUnwrap(c["expected"])
            // Foundation reads a JSON object into an unordered dictionary, so the order the keys went into the engine
            // in is lost here; `unknownFields` follows that order, so it is compared as a set (the other three engines
            // read the case's own text and keep the order).
            if canonical(sortingUnknownFields(expected)) != canonical(sortingUnknownFields(actual)) {
                failures.append("\(file.lastPathComponent) differs\n  expected \((try? json(expected)) ?? "?")\n  actual   \((try? json(actual)) ?? "?")")
            }
        }
        XCTAssertTrue(failures.isEmpty, "\(failures.count) difference(s) in \(files.count) feature cases:\n" + failures.joined(separator: "\n"))
    }

    func testEngineIsNotOlderThanTheFeatureCasesRequire() throws {
        let e = try engine()
        let url = try XCTUnwrap(Bundle(for: EngineTests.self).url(forResource: "feature-cases.lock", withExtension: "json"))
        let lock = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        let required = try XCTUnwrap(lock["engineVersion"] as? Int)
        XCTAssertGreaterThanOrEqual(e.info.engineVersion, required)
    }

    func testEngineIsNotOlderThanTheCasesRequire() throws {
        let e = try engine()
        let url = try XCTUnwrap(Bundle(for: EngineTests.self).url(forResource: "cases.lock", withExtension: "json"))
        let lock = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        let required = try XCTUnwrap(lock["engineVersion"] as? Int)
        XCTAssertGreaterThanOrEqual(e.info.engineVersion, required)
    }
}
