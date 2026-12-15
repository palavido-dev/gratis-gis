// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class ParentChoiceTests: XCTestCase {
    private func read(_ json: String) -> [ParentChoice] { ParentChoices.read(JSONValue.parse(json)) }

    func testReadsReasonCopyAndKeepsNumberKeysAsNumbers() {
        let c = read(#"[{"ruleId":"r","field":"park_gid","reason":"several","candidates":[{"key":7,"label":"A","copy":{"park_name":"A"}}]}]"#)[0]
        XCTAssertEqual(c.reason, .several)
        XCTAssertEqual(c.candidates[0].key, .number(7))
        XCTAssertEqual(c.candidates[0].copy["park_name"], .string("A"))
    }

    func testKeepsGivenOrderWithoutDistancesAndSortsWhenAllHaveOne() {
        let none = read(#"[{"ruleId":"r","field":"f","candidates":[{"key":"z","label":"Z"},{"key":"y","label":"Y"}]}]"#)[0]
        XCTAssertEqual(none.candidates.map(\.key), [.string("z"), .string("y")])
        let all = read(#"[{"ruleId":"r","field":"f","candidates":[{"key":"b","label":"B","distanceM":90},{"key":"a","label":"A","distanceM":40},{"key":"a","label":"again","distanceM":40}]}]"#)[0]
        XCTAssertEqual(all.candidates.map(\.key), [.string("a"), .string("b")])
    }

    func testKeepsAnEntryWithNoCandidatesAndDropsMalformedOnes() {
        XCTAssertEqual(read(#"[{"ruleId":"r","field":"f","candidates":[]}]"#)[0].candidates.count, 0)
        XCTAssertTrue(read(#"[null, 3, {"ruleId":1,"field":"x"}, {"ruleId":"r","field":""}]"#).isEmpty)
        XCTAssertTrue(ParentChoices.read(nil).isEmpty)
    }

    func testApplySetsKeyAndCopiedFieldsAndStillMissingSeesBlank() {
        let c = read(#"[{"ruleId":"r","field":"park_gid","candidates":[{"key":"abc","label":"Alpha","copy":{"park_name":"Alpha"}}]}]"#)[0]
        let next = ParentChoices.apply(["name": .string("Bench")], c, c.candidates[0])
        XCTAssertEqual(next["park_gid"], .string("abc"))
        XCTAssertEqual(next["park_name"], .string("Alpha"))
        XCTAssertTrue(ParentChoices.stillMissing([:], c))
        XCTAssertTrue(ParentChoices.stillMissing(["park_gid": .string(" ")], c))
        XCTAssertFalse(ParentChoices.stillMissing(next, c))
    }

    func testFormatsDistance() {
        XCTAssertEqual(ParentChoices.distanceText(119.6), "120 m")
        XCTAssertEqual(ParentChoices.distanceText(1400), "1.4 km")
    }

    func testKeepsOnlyEnabledLinkRules() {
        let rules = JSONValue.parse(#"[{"id":"a","kind":"link"},{"id":"b","kind":"calculate"},{"id":"c","kind":"link","enabled":false}]"#)
        XCTAssertEqual(LayerRules.linkRules(rules).compactMap { $0["id"]?.stringValue }, ["a"])
        XCTAssertTrue(LayerRules.linkRules(nil).isEmpty)
    }

    func testRoundTripsStoredRulesAndToleratesGarbage() {
        let stored: [String: JSONValue] = [LayerRules.layerKey("dl", "amenities"): .array([.object(["id": .string("a")])])]
        XCTAssertEqual(LayerRules.decode(LayerRules.encode(stored)), stored)
        XCTAssertTrue(LayerRules.decode(nil).isEmpty)
        XCTAssertTrue(LayerRules.decode("not json").isEmpty)
    }
}
