// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class AnswerCodecTests: XCTestCase {
    func testHexAndInfinityAreNotNumbers() {
        XCTAssertEqual(AnswerCodec.fromText(.number, "0x10"), .string("0x10"))
        XCTAssertEqual(AnswerCodec.fromText(.number, "inf"), .string("inf"))
        XCTAssertEqual(AnswerCodec.fromText(.number, "12.5"), .number(12.5))
    }

    func testBooleansAlsoReadSavedText() {
        XCTAssertEqual(AnswerCodec.toBoolean(.string("true")), true)
        XCTAssertEqual(AnswerCodec.toBoolean(.string("false")), false)
        XCTAssertNil(AnswerCodec.toBoolean(.string("yes")))
        XCTAssertEqual(AnswerCodec.toBoolean(.bool(false)), false)
    }

    func testAnEditsPhotoAnswerKeepsStoredDescriptorsAndAddsNewIds() {
        let stored: JSONValue = .object(["name": .string("a.jpg"), "key": .string("k1"), "url": .string("u1")])
        let current: JSONValue = .array([stored, .string("blob-1")])
        XCTAssertEqual(AnswerCodec.storedCount(current), 1)
        XCTAssertEqual(AnswerCodec.toBlobIds(current), ["blob-1"])
        XCTAssertEqual(AnswerCodec.blobAnswer(keepingStoredFrom: current, ids: ["blob-2", "blob-3"]),
                       .array([stored, .string("blob-2"), .string("blob-3")]))
        // Removing every new file leaves the stored ones; a question with nothing at all has no answer.
        XCTAssertEqual(AnswerCodec.blobAnswer(keepingStoredFrom: current, ids: []), .array([stored]))
        XCTAssertNil(AnswerCodec.blobAnswer(keepingStoredFrom: nil, ids: []))
        XCTAssertEqual(AnswerCodec.blobAnswer(keepingStoredFrom: nil, ids: ["x"]), .array([.string("x")]))
    }

    func testNewPhotoDescriptorsGoAfterTheOnesTheRecordHoldsAndRepeatsAreDropped() {
        func d(_ key: String) -> JSONValue { .object(["key": .string(key), "name": .string(key)]) }
        let merged = QueueDrain.mergeDescriptors(existing: .array([d("a"), d("b")]), added: .array([d("b"), d("c")]))
        XCTAssertEqual(merged, .array([d("a"), d("b"), d("c")]))
        XCTAssertEqual(QueueDrain.mergeDescriptors(existing: nil, added: .array([d("c")])), .array([d("c")]))
        // The record's list may arrive as JSON text.
        let text: JSONValue = .string(JSONValue.array([d("a")]).jsonString)
        XCTAssertEqual(QueueDrain.mergeDescriptors(existing: text, added: .array([d("z")])), .array([d("a"), d("z")]))
    }

    func testTakingAStoredDescriptorOffKeepsTheOthersAndTheNewIds() {
        func d(_ key: String) -> JSONValue { .object(["key": .string(key), "name": .string(key)]) }
        let current: JSONValue = .array([d("a"), d("b"), .string("blob-1")])
        XCTAssertEqual(AnswerCodec.removingStored(current, at: 0), .array([d("b"), .string("blob-1")]))
        XCTAssertEqual(AnswerCodec.removingStored(current, at: 1), .array([d("a"), .string("blob-1")]))
        XCTAssertEqual(AnswerCodec.removingStored(.array([d("a")]), at: 0), nil, "nothing left is no answer")
        XCTAssertEqual(AnswerCodec.removingStored(current, at: 2), current, "the id of a new file is not a stored file")
        XCTAssertEqual(AnswerCodec.removingStored(current, at: -1), current)
    }

    func testStoredDescriptorsAlsoReadAListWrittenAsText() {
        let d: JSONValue = .object(["key": .string("a"), "name": .string("a.jpg")])
        let text: JSONValue = .string(JSONValue.array([d]).jsonString)
        XCTAssertEqual(AnswerCodec.storedDescriptors(text), [d])
        XCTAssertEqual(AnswerCodec.removingStored(text, at: 0), nil)
        XCTAssertEqual(AnswerCodec.storedDescriptors(nil), [])
    }

    func testAPickedNumberIsStoredAndReadBack() {
        XCTAssertEqual(AnswerCodec.fromNumber(4), .number(4))
        XCTAssertEqual(AnswerCodec.fromNumber(2.5), .number(2.5))
        XCTAssertNil(AnswerCodec.fromNumber(nil))
        XCTAssertNil(AnswerCodec.fromNumber(.nan))
        XCTAssertEqual(AnswerCodec.toNumber(.number(4)), 4)
        XCTAssertNil(AnswerCodec.toNumber(nil))
        XCTAssertNil(AnswerCodec.toNumber(.string("abc")))
        XCTAssertEqual(AnswerCodec.toText(AnswerCodec.fromNumber(4)), "4", "a whole answer reads as 4, not 4.0")
    }

    func testASliderSnapsToItsStepInsideItsRange() {
        XCTAssertEqual(SliderQuestionView.snap(47, lo: 0, hi: 100, step: 5), 45)
        XCTAssertEqual(SliderQuestionView.snap(48, lo: 0, hi: 100, step: 5), 50)
        XCTAssertEqual(SliderQuestionView.snap(130, lo: 0, hi: 100, step: 5), 100)
        XCTAssertEqual(SliderQuestionView.snap(0.31, lo: 0, hi: 1, step: 0.1), 0.3)
    }

    func testASliderStoresAFingerDragOnLiftAndAVoiceOverAdjustAtOnce() {
        var c = SliderCommit()
        // A finger: nothing is stored while it drags, the position is stored when it lifts.
        XCTAssertNil(c.editing(true, position: 0))
        XCTAssertNil(c.moved(to: 20))
        XCTAssertTrue(c.dragging)
        XCTAssertEqual(c.editing(false, position: 25), 25)
        XCTAssertFalse(c.dragging)
        // VoiceOver's swipe up or down moves the value with no finger down and no editing callbacks.
        XCTAssertEqual(c.moved(to: 30), 30)
        XCTAssertFalse(c.dragging)
        XCTAssertEqual(c.moved(to: 35), 35)
    }

    func testConsentStoresWhenItWasTicked() {
        let now = Date(timeIntervalSince1970: 1_766_512_800.123456)
        let ticked = AnswerCodec.acknowledge(true, body: "I consent", agreeLabel: "I agree", now: now)
        XCTAssertTrue(AnswerCodec.toAcknowledged(ticked))
        if case .object(let o) = ticked {
            XCTAssertEqual(o["body"], .string("I consent"))
            XCTAssertEqual(o["agreeLabel"], .string("I agree"))
        } else { XCTFail("not an object") }
        XCTAssertEqual(AnswerCodec.acknowledgedAt(ticked)?.hasSuffix("Z"), true)
        XCTAssertEqual(AnswerCodec.acknowledgedAt(ticked)?.count, 24, "ISO instant to the millisecond, like the web")
        XCTAssertFalse(AnswerCodec.toAcknowledged(AnswerCodec.acknowledge(false)))
        XCTAssertNil(AnswerCodec.acknowledgedAt(AnswerCodec.acknowledge(false)))
        XCTAssertFalse(AnswerCodec.toAcknowledged(nil))
    }

    func testNameAndAddressPartsLeaveEmptyOnesOut() {
        let answer = AnswerCodec.fromParts(["first": "Ana", "middle": "", "last": "Ruiz"])
        XCTAssertEqual(AnswerCodec.toParts(answer), ["first": "Ana", "last": "Ruiz"])
        XCTAssertNil(AnswerCodec.fromParts(["first": "", "last": ""]))
        XCTAssertNil(AnswerCodec.fromParts([:]))
        XCTAssertEqual(AnswerCodec.toParts(nil), [:])
    }

    func testATickedConsentShowsLocalTimeNotTheUtcDate() {
        // 5 PM Pacific on Dec 23 is already Dec 24 in UTC.
        let shown = AcknowledgeQuestionView.tickedAtText("2026-12-24T01:00:00.000Z",
                                                         timeZone: TimeZone(identifier: "America/Los_Angeles")!,
                                                         locale: Locale(identifier: "en_US"))
        XCTAssertTrue(shown.contains("Dec 23, 2026"), shown)
        XCTAssertEqual(AcknowledgeQuestionView.tickedAtText("not a date"), "not a date")
    }
}
