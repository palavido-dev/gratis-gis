// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// The phone's spoken and tone feedback can be created, used and let go of again and again without a callback from the
/// audio system reaching an object that is gone.
@MainActor
final class VoiceFeedbackTests: XCTestCase {
    override func tearDown() async throws {
        VoiceFeedback.retireSeconds = 5
    }

    func testCreatingSpeakingAndReleasingManyTimesInARowIsSteady() async {
        VoiceFeedback.retireSeconds = 0.3
        for _ in 0..<40 {
            let feedback = VoiceFeedback { _ in }
            feedback.tone(VoiceTones.saved)
            feedback.speak("saved")
            feedback.release()
        }
        // What was let go of is kept for a moment, then really freed.
        XCTAssertGreaterThan(VoiceFeedback.retiredNow, 0)
        try? await Task.sleep(nanoseconds: 800_000_000)
        XCTAssertEqual(VoiceFeedback.retiredNow, 0)
    }

    /// The shape of the CI crash: sessions that speak and play a tone and are simply dropped, never released.
    func testDroppingSpeakingFeedbackWithoutReleaseManyTimesInARowIsSteady() async {
        VoiceFeedback.retireSeconds = 0.5
        for _ in 0..<40 {
            autoreleasepool {
                let feedback = VoiceFeedback { _ in }
                feedback.tone(VoiceTones.saved)
                feedback.tone(VoiceTones.saved)
                feedback.speak("no fix yet")
            }
        }
        try? await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertGreaterThan(VoiceFeedback.retiredNow, 0)
        try? await Task.sleep(nanoseconds: 1_500_000_000)
        XCTAssertEqual(VoiceFeedback.retiredNow, 0)
    }

    func testReleasingMidSentenceTellsTheMicrophoneSpeechIsOver() {
        var calls: [Bool] = []
        let feedback = VoiceFeedback { calls.append($0) }
        feedback.speak("point saved")
        feedback.release()
        XCTAssertEqual(calls, [true, false])
    }

    func testNothingIsToldAfterReleaseAndANewSessionWorksAtOnce() async {
        VoiceFeedback.retireSeconds = 0.3
        var oldCalls = 0
        let old = VoiceFeedback { _ in oldCalls += 1 }
        old.speak("point saved")
        old.release()
        let before = oldCalls
        // A new session started straight away speaks and is told, and the old one is silent.
        var newCalls = 0
        let fresh = VoiceFeedback { _ in newCalls += 1 }
        fresh.speak("saved")
        try? await Task.sleep(nanoseconds: 500_000_000)
        XCTAssertEqual(oldCalls, before, "the released feedback was called back")
        XCTAssertGreaterThan(newCalls, 0)
        fresh.release()
    }
}
