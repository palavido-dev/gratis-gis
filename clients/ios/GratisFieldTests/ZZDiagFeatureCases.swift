// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// TEMPORARY: the same feature-case run in a class that sorts last, so its failure text is in the CI log tail.
final class ZZDiagFeatureCases: XCTestCase {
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
            var args: [String: Any] = ["fields": c["fields"] as Any, "properties": c["properties"] as Any]
            if let options = c["options"] { args["options"] = options }
            let actual = try ok(e.callBlocking("feature.validate", json(args)), "feature.validate (\(file.lastPathComponent))")
            let expected = try XCTUnwrap(c["expected"])
            if canonical(expected) != canonical(actual) {
                failures.append("\(file.lastPathComponent) differs\n  expected \((try? json(expected)) ?? "?")\n  actual   \((try? json(actual)) ?? "?")")
            }
        }
        XCTAssertTrue(failures.isEmpty, "\(failures.count) difference(s) in \(files.count) feature cases:\n" + failures.joined(separator: "\n"))
    }

}
