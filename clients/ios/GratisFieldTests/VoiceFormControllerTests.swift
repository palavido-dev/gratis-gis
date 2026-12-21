// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// The same cases as the Android `VoiceFormControllerTest`.
final class VoiceFormControllerTests: XCTestCase {
    private static let schemaText = """
    {"title":"Transect","questions":[
      {"id":"species","type":"select-one","label":"Species","choices":[
        {"value":"cobr","label":"Coyote brush"},{"value":"blsa","label":"Black sage"}]},
      {"id":"cover","type":"number","label":"Cover","min":0,"max":100},
      {"id":"height","type":"number","label":"Height","min":0,"max":30},
      {"id":"flowering","type":"boolean","label":"Flowering"}
    ]}
    """

    private static var schema: JSONObject {
        guard case .object(let o)? = JSONValue.parse(schemaText) else { fatalError("bad schema") }
        return o
    }

    private var vocab: VoiceVocabulary { VoiceVocabulary.from(FormModelParser.parse(Self.schema)) }
    private func controller(next: Bool = false) -> VoiceFormController { VoiceFormController(vocab: vocab, pointStartsNext: next) }

    private func snap(_ pairs: [String: JSONValue] = [:]) -> FormSnapshot {
        var s = FormSnapshot()
        s.response = pairs
        return s
    }

    func testANamedExactAnswerIsABeepAndTheValueIsOnTheForm() {
        let rs = controller().handle("cover forty", snapshot: snap(), context: ParseContext())
        XCTAssertEqual(rs.count, 1)
        XCTAssertEqual(rs[0].writes, [AnswerWrite(path: "cover", value: .number(40), previous: nil)])
        XCTAssertEqual(rs[0].cue, .answer)
        XCTAssertNil(rs[0].speak)
    }

    func testAGuessedAnswerIsReadBackWithTheFieldNameAndMarkedForChecking() {
        let r = controller().handle("five", snapshot: snap(), context: ParseContext())[0]
        XCTAssertEqual(r.speak, "Cover set to 5")
        XCTAssertEqual(r.cue, .answerCheck)
        XCTAssertTrue(r.line.contains("assumed Cover"), r.line)
    }

    func testUndoPutsBackWhatWasThereBefore() {
        let c = controller()
        _ = c.handle("cover forty", snapshot: snap(["cover": .number(10)]), context: ParseContext())
        let u = c.handle("undo", snapshot: snap(["cover": .number(40)]), context: ParseContext())[0]
        XCTAssertEqual(u.writes, [AnswerWrite(path: "cover", value: .number(10), previous: .number(40))])
        XCTAssertEqual(u.cue, .undo)
        let again = c.handle("undo", snapshot: snap(), context: ParseContext())[0]
        XCTAssertEqual(again.cue, .rejected)
        XCTAssertTrue(again.writes.isEmpty)
    }

    func testUndoOfAFirstAnswerClearsIt() {
        let c = controller()
        _ = c.handle("cover forty", snapshot: snap(), context: ParseContext())
        let u = c.handle("undo", snapshot: snap(["cover": .number(40)]), context: ParseContext())[0]
        XCTAssertEqual(u.writes.count, 1)
        XCTAssertNil(u.writes[0].value)
    }

    func testSayingAFieldTwiceInOnePhraseUndoesBackToWhatWasReallyThere() {
        let c = controller()
        _ = c.handle("cover forty cover fifty", snapshot: snap(["cover": .number(10)]), context: ParseContext())
        _ = c.handle("undo", snapshot: snap(["cover": .number(50)]), context: ParseContext())
        let second = c.handle("undo", snapshot: snap(["cover": .number(40)]), context: ParseContext())[0]
        XCTAssertEqual(second.writes[0].value, .number(10))
    }

    func testReadBackUsesTheListLabelNotTheStoredCode() {
        let r = controller().handle("reread", snapshot: snap(["species": .string("cobr"), "cover": .number(40), "height": .number(3)]), context: ParseContext())[0]
        XCTAssertEqual(r.speak, "Species set to Coyote brush. Cover set to 40. Height set to 3")
    }

    func testDoneSaysSoAndPauseIgnoresEverythingUntilResume() {
        let c = controller()
        let done = c.handle("done", snapshot: snap(), context: ParseContext())[0]
        XCTAssertTrue(done.done)
        // Nothing is confirmed until the save has worked.
        XCTAssertNil(done.speak)
        XCTAssertEqual(done.cue, .none)
        _ = c.handle("pause", snapshot: snap(), context: ParseContext())
        XCTAssertTrue(c.paused)
        XCTAssertTrue(c.handle("cover forty", snapshot: snap(), context: ParseContext()).isEmpty)
        XCTAssertEqual(c.handle("resume", snapshot: snap(), context: ParseContext())[0].cue, .resumed)
        XCTAssertEqual(c.handle("cover forty", snapshot: snap(), context: ParseContext()).count, 1)
    }

    func testARejectionIsSpokenWithWhatWasNotUnderstood() {
        let r = controller().handle("cover forty forty", snapshot: snap(), context: ParseContext())[0]
        XCTAssertEqual(r.cue, .rejected)
        XCTAssertTrue(r.writes.isEmpty)
        let spoken = r.speak ?? ""
        XCTAssertTrue(spoken.hasPrefix("not understood, cover forty forty"), spoken)
        XCTAssertTrue(spoken.hasSuffix("say it again"), spoken)
    }

    func testTheUsableGuessWinsOverAnUnusableFirstOne() {
        let c = controller()
        XCTAssertEqual(c.choose(["cover for tea", "cover forty"], context: ParseContext()), VoiceChosen(text: "cover forty", fallback: true))
        XCTAssertEqual(c.choose(["cover forty", "cover fifty"], context: ParseContext()), VoiceChosen(text: "cover forty", fallback: false))
        XCTAssertEqual(c.choose(["blah", "bleh"], context: ParseContext()), VoiceChosen(text: "blah", fallback: false))
        XCTAssertTrue(c.choose([], context: ParseContext()).text.isEmpty)
    }

    func testAnAnswerFromALowerRecognizerGuessIsReadAloudForChecking() {
        let r = controller().handle("cover forty", snapshot: snap(), context: ParseContext(), fallback: true)[0]
        XCTAssertEqual(r.cue, .answerCheck)
        XCTAssertEqual(r.speak, "Cover set to 40")
    }

    func testUndoDoesNotOverwriteAHandCorrection() {
        let c = controller()
        _ = c.handle("cover forty", snapshot: snap(["cover": .number(10)]), context: ParseContext())
        // The person changed it to 45 by hand; "undo" must not put back 10.
        let u = c.handle("undo", snapshot: snap(["cover": .number(45)]), context: ParseContext())[0]
        XCTAssertTrue(u.writes.isEmpty)
        XCTAssertEqual(u.cue, .rejected)
        XCTAssertTrue((u.speak ?? "").contains("changed by hand"))
    }

    func testNothingThePhoneSaysIsEverWrittenAsAnAnswerWhenHeardAgain() {
        let c = controller()
        var said: [String] = []
        let reread = snap(["species": .string("cobr"), "cover": .number(40), "flowering": .string("true")])
        let inputs: [(String, FormSnapshot)] = [
            ("cover forty", snap()), ("five", snap()), ("cover forty forty", snap()), ("species purple", snap()), ("undo", snap()),
            ("reread", reread), ("done", snap()), ("point", snap()), ("note hello", snap()),
        ]
        for (text, s) in inputs { for r in c.handle(text, snapshot: s, context: ParseContext()) { if let t = r.speak { said.append(t) } } }
        for r in c.handle("undo", snapshot: snap(), context: ParseContext()) { if let t = r.speak { said.append(t) } }
        XCTAssertFalse(said.isEmpty)
        for sentence in said {
            let echoed = controller().handle(sentence, snapshot: snap(), context: ParseContext())
            XCTAssertTrue(echoed.allSatisfy { $0.writes.isEmpty }, sentence)
        }
    }

    func testEveryRefusedSaveIsSpokenWithTheFieldNameAndNeverHeardAsAnAnswer() {
        let model = FormModelParser.parse(Self.schema)
        let errors = ["species": "required"]
        let first = VoiceFormController.notSaved(model: model, errors: errors, message: nil)
        let second = VoiceFormController.notSaved(model: model, errors: errors, message: nil)
        XCTAssertEqual(first, "not saved, Species, required")
        XCTAssertEqual(first, second)
        XCTAssertEqual(VoiceFormController.notSaved(model: model, errors: [:], message: "location is required"), "not saved, location is required")
        XCTAssertEqual(VoiceFormController.notSaved(model: model, errors: [:], message: nil), "not saved, check the form")
        for t in [first, "not saved, location is required", "not saved, check the form"] {
            XCTAssertTrue(controller().handle(t, snapshot: snap(), context: ParseContext()).allSatisfy { $0.writes.isEmpty }, t)
        }
    }

    func testPointOnAFormIsForTheMapUnlessASessionIsOn() {
        let alone = controller().handle("point", snapshot: snap(), context: ParseContext())[0]
        XCTAssertEqual(alone.cue, .rejected)
        XCTAssertFalse(alone.next)

        let session = controller(next: true)
        let r = session.handle("cover forty point height three", snapshot: snap(), context: ParseContext())
        // The answer before "point" is kept, "point" closes this record, and what follows belongs to the next one.
        XCTAssertEqual(r.flatMap { $0.writes }.map { $0.path }, ["cover"])
        let last = r[r.count - 1]
        XCTAssertTrue(last.done)
        XCTAssertTrue(last.next)
        XCTAssertEqual(r.count, 2)
        XCTAssertEqual(last.carry, "height three")

        // Said to the next record's own controller, it lands there.
        let carried = controller(next: true).handle(last.carry ?? "", snapshot: snap(), context: ParseContext())
        XCTAssertEqual(carried.flatMap { $0.writes }.map { $0.path }, ["height"])

        // "Point" alone carries nothing.
        XCTAssertNil(session.handle("point", snapshot: snap(), context: ParseContext())[0].carry)
    }
}
