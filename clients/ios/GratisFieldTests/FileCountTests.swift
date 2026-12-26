// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// An audio or file question holds its author's maxCount only when one is set (the portal imposes none otherwise), and a
/// file the record already holds counts against it.
final class FileCountTests: XCTestCase {
    func testNoCountMeansNoLimitForAudioAndFiles() {
        XCTAssertNil(AttachmentQuestionView.room(kind: .audio, maxCount: nil, stored: 0))
        XCTAssertNil(AttachmentQuestionView.room(kind: .file, maxCount: nil, stored: 3))
    }

    func testAnExplicitCountLeavesWhatTheRecordDoesNotHold() {
        XCTAssertEqual(AttachmentQuestionView.room(kind: .file, maxCount: 3, stored: 0), 3)
        XCTAssertEqual(AttachmentQuestionView.room(kind: .audio, maxCount: 3, stored: 2), 1)
        XCTAssertEqual(AttachmentQuestionView.room(kind: .file, maxCount: 0, stored: 0), 1)
    }

    func testARecordAlreadyOverTheCountHasNoRoomButIsNotAnError() {
        XCTAssertEqual(AttachmentQuestionView.room(kind: .file, maxCount: 2, stored: 5), 0)
    }

    func testOtherKindsAreNotCountedHere() {
        XCTAssertNil(AttachmentQuestionView.room(kind: .signature, maxCount: 1, stored: 0))
        XCTAssertNil(AttachmentQuestionView.room(kind: .photo, maxCount: 1, stored: 0))
    }
}
