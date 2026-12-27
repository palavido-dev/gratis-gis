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

    func testNothingIsToldAfterReleaseAndANewSessionWorksAtOnce() async {
        VoiceFeedback.retireSeconds = 0.3
        var oldCalls = 0
        let old = VoiceFeedback { _ in oldCalls += 1 }
        old.speak("point saved")
        let before = oldCalls
        old.release()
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
