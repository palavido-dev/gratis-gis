// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

@MainActor
final class VoiceHintsTests: XCTestCase {
    private func question(_ id: String, _ kind: QuestionKind = .number, children: [FormQuestion] = []) -> FormQuestion {
        var q = FormQuestion(id: id, type: "t", kind: kind, label: id)
        q.children = children
        return q
    }

    private func snapshot(_ response: JSONObject = [:], hidden: Set<String> = [], readOnly: Set<String> = []) -> FormSnapshot {
        var s = FormSnapshot()
        s.response = response
        for id in hidden { s.states[id] = QuestionState(path: id, id: id, visible: false, required: false, readOnly: false) }
        for id in readOnly { s.states[id] = QuestionState(path: id, id: id, visible: true, required: false, readOnly: true) }
        return s
    }

    func testTheNextQuestionIsTheFirstUnansweredOneVoiceCanFill() {
        let qs = [question("a"), question("b"), question("c")]
        let ids: Set<String> = ["a", "b", "c"]
        XCTAssertEqual(VoiceHints.firstUnanswered(qs, snapshot: snapshot(), voiceIds: ids), "a")
        XCTAssertEqual(VoiceHints.firstUnanswered(qs, snapshot: snapshot(["a": .number(1)]), voiceIds: ids), "b")
        XCTAssertEqual(VoiceHints.firstUnanswered(qs, snapshot: snapshot(["a": .number(1), "b": .string("")]), voiceIds: ids), "b")
        XCTAssertNil(VoiceHints.firstUnanswered(qs, snapshot: snapshot(["a": .number(1), "b": .number(2), "c": .number(3)]), voiceIds: ids))
    }

    func testHiddenReadOnlyAndNonVoiceQuestionsAreSkipped() {
        let qs = [question("a"), question("b"), question("c"), question("d")]
        let snap = snapshot(hidden: ["a"], readOnly: ["b"])
        XCTAssertEqual(VoiceHints.firstUnanswered(qs, snapshot: snap, voiceIds: ["a", "b", "d"]), "d")
    }

    func testGroupsAreSearchedAndRepeatsAreNot() {
        let qs = [question("rep", .repeatGroup, children: [question("x")]), question("g", .group, children: [question("inner")])]
        XCTAssertEqual(VoiceHints.firstUnanswered(qs, snapshot: snapshot(), voiceIds: ["x", "inner"]), "inner")
    }

    func testTheSpotlightClearsAndTheSavedCountRestartsWithANewSession() async {
        let mic = VoiceMic()
        mic.markFilled("a", holdSeconds: 1)
        XCTAssertEqual(mic.spotlight, "a")
        for _ in 0..<200 where mic.spotlight != nil { try? await Task.sleep(nanoseconds: 50_000_000) }
        XCTAssertNil(mic.spotlight)
        mic.markSaved()
        XCTAssertEqual(mic.savedNotice, 1)
        mic.markSaved()
        XCTAssertEqual(mic.savedNotice, 2)
        mic.resetSavedPoints()
        XCTAssertNil(mic.savedNotice)
        mic.markSaved()
        XCTAssertEqual(mic.savedNotice, 1)
    }

    /// The form follows the microphone through VoiceInput: the lit question and listening come and go there, so the form
    /// redraws when the light times out and when listening stops (the case a held 600 s light in the UI test cannot show).
    func testTheFormSeesTheLightTimeOutAndListeningStop() async {
        let input = VoiceInput()
        input.mic.showForPreview(status: .listening, partial: nil, notCommand: nil, saved: nil, line: nil)
        input.mic.markFilled("a", holdSeconds: 1)
        // Wait for what is expected, polling, so a slow machine only makes the test longer, never wrong.
        func settle(_ condition: () -> Bool) async {
            for _ in 0..<200 where !condition() { try? await Task.sleep(nanoseconds: 50_000_000) }
        }
        await settle { input.listening && input.lit == "a" }
        XCTAssertTrue(input.listening)
        XCTAssertEqual(input.lit, "a")
        await settle { input.lit == nil }
        XCTAssertNil(input.lit, "the light stayed on after its time")
        input.mic.stop()
        await settle { !input.listening }
        XCTAssertFalse(input.listening, "the outlines stayed after listening stopped")
    }
}
