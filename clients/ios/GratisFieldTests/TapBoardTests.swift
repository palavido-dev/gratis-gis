// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class TapBoardTests: XCTestCase {
    private let board = """
    {"mapId":"m","tapButtons":{"defaultView":true,"buttons":[
      {"id":"a","label":" Pothole ","color":"#aa3300","size":"large","dataLayerId":"L1","layerKey":"roads","values":{"kind":"pothole","severity":2}},
      {"id":"b","label":"Sign down","dataLayerId":"L1","layerKey":"signs","values":{},"confirmOnMap":true},
      {"id":"","label":"No id","dataLayerId":"L1","values":{}},
      {"id":"c","label":"","dataLayerId":"L1","values":{}},
      {"id":"d","label":"Bad color","color":"red","dataLayerId":"L1","values":{}}
    ]}}
    """

    func testReadsButtonsInOrderAndSkipsUnreadableOnes() {
        let b = TapBoard.buttons(dataJson: board)
        XCTAssertEqual(b.map(\.id), ["a", "b", "d"])
        XCTAssertEqual(b[0].label, "Pothole")
        XCTAssertEqual(b[0].color, "#aa3300")
        XCTAssertTrue(b[0].large)
        XCTAssertEqual(b[0].layerKey, "roads")
        XCTAssertFalse(b[1].large)
        XCTAssertNil(b[1].color)
        XCTAssertTrue(b[1].confirmOnMap)
        XCTAssertNil(b[2].color)
    }

    func testNoBoardMeansNoButtons() {
        XCTAssertTrue(TapBoard.buttons(dataJson: nil).isEmpty)
        XCTAssertTrue(TapBoard.buttons(dataJson: "not json").isEmpty)
        XCTAssertTrue(TapBoard.buttons(dataJson: "{\"mapId\":\"m\"}").isEmpty)
    }

    func testOpensOnTapNeedsTheFlagAndAButton() {
        XCTAssertTrue(TapBoard.opensOnTap(dataJson: board))
        XCTAssertFalse(TapBoard.opensOnTap(dataJson: "{\"tapButtons\":{\"defaultView\":true,\"buttons\":[]}}"))
        XCTAssertFalse(TapBoard.opensOnTap(dataJson: "{\"tapButtons\":{\"buttons\":[{\"id\":\"a\",\"label\":\"A\",\"dataLayerId\":\"L\",\"values\":{}}]}}"))
    }
}
