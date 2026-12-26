// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class SketchBudgetTests: XCTestCase {
    private func url(_ chars: Int) -> String { "data:image/png;base64," + String(repeating: "A", count: chars - 22) }

    func testInlinePicturesAreCountedAtAnyDepthAndOtherTextIsNot() {
        let text = "{\"a\":\"\(url(100))\",\"note\":\"data text\",\"rows\":[{\"s\":\"\(url(50))\"},{\"s\":\"plain\"}],\"n\":3}"
        XCTAssertEqual(SketchBudget.inlinePictureChars(JSONValue.parse(text)), 150)
        XCTAssertEqual(SketchBudget.inlinePictureChars(nil), 0)
    }

    func testNoPictureBehindStaysPngAndGoesSmallerBeforeRefusing() {
        var calls: [String] = []
        let out = SketchBudget.export(hasBackground: false, otherChars: 0) { w, j in
            calls.append("\(w)\(j ? "j" : "p")")
            return self.url(w == 512 ? 200_000 : 400_000)
        }
        XCTAssertEqual(calls, ["1024p", "768p", "512p"])
        guard case .saved(_, let width, let jpeg) = out else { return XCTFail("not saved") }
        XCTAssertEqual(width, 512)
        XCTAssertFalse(jpeg)
        XCTAssertEqual(SketchBudget.export(hasBackground: false, otherChars: 0) { _, _ in self.url(400_000) }, .tooDetailed)
    }

    func testAPlainPlanOverAPictureStaysPngWhenItFits() {
        let out = SketchBudget.export(hasBackground: true, otherChars: 0) { _, j in self.url(j ? 50_000 : 250_000) }
        guard case .saved(_, let width, let jpeg) = out else { return XCTFail("not saved") }
        XCTAssertEqual(width, 1024)
        XCTAssertFalse(jpeg)
    }

    func testAPhotoBehindGoesToJpegAndDownTheWidthsInOrder() {
        var calls: [String] = []
        let out = SketchBudget.export(hasBackground: true, otherChars: 0) { w, j in
            calls.append("\(w)\(j ? "j" : "p")")
            if !j { return self.url(900_000) }
            return self.url(w == 1024 ? 450_000 : w == 768 ? 280_000 : 150_000)
        }
        XCTAssertEqual(calls, ["1024p", "1024j", "768j"])
        guard case .saved(_, let width, let jpeg) = out else { return XCTFail("not saved") }
        XCTAssertEqual(width, 768)
        XCTAssertTrue(jpeg)
    }

    func testARecordAlreadyHoldingManyPicturesRefusesASmallSketch() {
        XCTAssertEqual(SketchBudget.export(hasBackground: false, otherChars: 500_000) { _, _ in self.url(150_000) }, .recordFull)
        if case .saved = SketchBudget.export(hasBackground: false, otherChars: 400_000, encode: { _, _ in self.url(150_000) }) {} else { XCTFail("should fit") }
    }

    func testTooBigAtTheSmallestSizeIsTooDetailedNotRecordFull() {
        XCTAssertEqual(SketchBudget.export(hasBackground: true, otherChars: 0) { _, _ in self.url(SketchBudget.oneMax + 1) }, .tooDetailed)
    }

    func testTheCanvasShapeIsTheAuthorsKeptToASaneRangeAndSixteenToNineWhenUnusable() {
        XCTAssertEqual(SketchBudget.aspect(nil), 16.0 / 9.0, accuracy: 1e-9)
        XCTAssertEqual(SketchBudget.aspect(0), 16.0 / 9.0, accuracy: 1e-9)
        XCTAssertEqual(SketchBudget.aspect(-2), 16.0 / 9.0, accuracy: 1e-9)
        XCTAssertEqual(SketchBudget.aspect(.nan), 16.0 / 9.0, accuracy: 1e-9)
        XCTAssertEqual(SketchBudget.aspect(1.5), 1.5, accuracy: 1e-9)
        XCTAssertEqual(SketchBudget.aspect(40), 4, accuracy: 1e-9)
        XCTAssertEqual(SketchBudget.aspect(0.01), 0.5, accuracy: 1e-9)
    }

    func testThePenIsFourWideOnA1024CanvasAndScalesWithIt() {
        XCTAssertEqual(SketchBudget.penWidth(1024), 4, accuracy: 1e-6)
        XCTAssertEqual(SketchBudget.penWidth(512), 2, accuracy: 1e-6)
    }

    /// A drawn picture goes through the real encoder and back: a plain page stays a small PNG, a photo behind it goes to JPEG,
    /// and a saved picture reads back at its size.
    func testADrawingIsEncodedAndReadBackAndAPhotoBehindItBecomesAJpeg() {
        let strokes: [[CGPoint]] = [[CGPoint(x: 0.1, y: 0.1), CGPoint(x: 0.9, y: 0.9)], [CGPoint(x: 0.5, y: 0.5)]]
        let png = SketchRender.render(width: 512, aspect: 16.0 / 9.0, background: nil, strokes: strokes, jpeg: false)
        XCTAssertTrue(png.hasPrefix("data:image/png;base64,"))
        XCTAssertLessThan(png.count, SketchBudget.oneMax)
        let back = SketchRender.decode(png, maxEdge: 1600)
        XCTAssertEqual(back?.size.width, 512)
        let photo = UIGraphicsImageRenderer(size: CGSize(width: 64, height: 64)).image { ctx in
            UIColor.green.setFill(); ctx.fill(CGRect(x: 0, y: 0, width: 64, height: 64))
        }
        let jpeg = SketchRender.render(width: 512, aspect: 16.0 / 9.0, background: photo, strokes: strokes, jpeg: true)
        XCTAssertTrue(jpeg.hasPrefix("data:image/jpeg;base64,"))
        XCTAssertNotNil(SketchRender.decode(jpeg, maxEdge: 1600))
        XCTAssertNil(SketchRender.decode("data:image/png;base64,not a picture", maxEdge: 1600))
        XCTAssertNil(SketchRender.decode("hello", maxEdge: 1600))
    }
}
