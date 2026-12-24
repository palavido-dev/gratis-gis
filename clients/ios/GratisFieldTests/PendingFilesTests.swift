// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class PendingFilesTests: XCTestCase {
    private func obj(_ text: String) -> JSONObject {
        guard case .object(let o)? = JSONValue.parse(text) else { fatalError("not an object: \(text)") }
        return o
    }

    private let answer = #"{"visits":[{"note":"a","photo":[{"name":"s.jpg","key":"k"},{"pendingFile":"f1"}]},{"photo":[{"pendingFile":"f2"}]}],"x":1}"#

    func testEveryPlaceholderIsFoundWhereverItSits() {
        XCTAssertEqual(PendingFiles.all(.object(obj(answer))), ["f1", "f2"])
        XCTAssertTrue(PendingFiles.hasAny(.object(obj(answer))))
        XCTAssertFalse(PendingFiles.hasAny(.object(obj(#"{"a":[{"name":"s.jpg"}]}"#))))
    }

    func testOpeningTurnsPlaceholdersBackIntoPlainIds() {
        let ids = PendingFiles.toIds(obj(answer))
        XCTAssertEqual(ids, obj(#"{"visits":[{"note":"a","photo":[{"name":"s.jpg","key":"k"},"f1"]},{"photo":["f2"]}],"x":1}"#))
    }

    func testALandedFileTakesItsPlaceholdersPlaceAndNoOtherIsTouched() {
        let d: JSONValue = .object(["name": .string("p.jpg"), "key": .string("k2")])
        let out = PendingFiles.resolve(obj(answer), blobId: "f1", descriptor: d)
        XCTAssertEqual(PendingFiles.all(.object(out)), ["f2"])
        XCTAssertEqual(out, obj(#"{"visits":[{"note":"a","photo":[{"name":"s.jpg","key":"k"},{"name":"p.jpg","key":"k2"}]},{"photo":[{"pendingFile":"f2"}]}],"x":1}"#))
    }

    func testResolveAllSwapsEveryNamedFile() {
        let out = PendingFiles.resolveAll(obj(answer), ["f1": .object(["key": .string("a")]), "f2": .object(["key": .string("b")])])
        XCTAssertFalse(PendingFiles.hasAny(.object(out)))
    }

    func testTakingAFileOffRemovesItsPlaceholder() {
        let out = PendingFiles.remove(obj(answer), blobId: "f2")
        XCTAssertEqual(PendingFiles.all(.object(out)), ["f1"])
    }

    func testTheRemovedEntrysAnswersGoAndLaterOnesMoveUp() {
        XCTAssertNil(EntryPaths.afterRemoval("visits[1].photo", groupPath: "visits", removed: 1))
        XCTAssertEqual(EntryPaths.afterRemoval("visits[2].photo", groupPath: "visits", removed: 1), "visits[1].photo")
        XCTAssertEqual(EntryPaths.afterRemoval("visits[0].photo", groupPath: "visits", removed: 1), "visits[0].photo")
        XCTAssertEqual(EntryPaths.afterRemoval("p", groupPath: "visits", removed: 0), "p")
        XCTAssertEqual(EntryPaths.afterRemoval("other[3].photo", groupPath: "visits", removed: 0), "other[3].photo")
        XCTAssertEqual(EntryPaths.afterRemoval("visits[1].samples[2].photo", groupPath: "visits", removed: 0), "visits[0].samples[2].photo")
    }
}
