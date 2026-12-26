// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class LeftoverFilesTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 100 * 24 * 3600)
    private var old: Date { now.addingTimeInterval(-LeftoverFiles.oldInterval - 1) }
    private var young: Date { now.addingTimeInterval(-1000) }

    private func photo(_ id: String, _ at: Date? = nil, bytes: Int64 = 100) -> DiskFile { DiskFile(path: "/b/\(id)", bytes: bytes, modified: at ?? old) }
    private func package(_ name: String, _ at: Date? = nil, bytes: Int64 = 1000) -> DiskFile { DiskFile(path: "/p/c1/\(name)", bytes: bytes, modified: at ?? old) }

    func testAnOldPhotoNothingNamesIsCounted() {
        XCTAssertEqual(LeftoverFiles.count(photos: [photo("p1")], packages: [], namedPaths: [], texts: [], now: now), LeftoverReport(count: 1, bytes: 100))
    }

    func testAPhotoARowNamesIsNotCounted() {
        XCTAssertEqual(LeftoverFiles.count(photos: [photo("p1")], packages: [], namedPaths: ["/b/p1"], texts: [], now: now), LeftoverReport(count: 0, bytes: 0))
    }

    func testAPhotoAKeptEditADraftOrAQueuedRowNamesIsNotCounted() {
        for text in ["{\"photos\":[\"p1\"]}", "{\"attachments\":[\"p1\"]}", "p1"] {
            XCTAssertEqual(LeftoverFiles.count(photos: [photo("p1")], packages: [], namedPaths: [], texts: ["x", text], now: now),
                           LeftoverReport(count: 0, bytes: 0), text)
        }
    }

    func testAYoungFileIsNeverCounted() {
        XCTAssertEqual(LeftoverFiles.count(photos: [photo("p1", young)], packages: [package("a.pmtiles", young)], namedPaths: [], texts: [], now: now),
                       LeftoverReport(count: 0, bytes: 0))
    }

    func testAPartialDownloadCountsAfterADayButAPackageNeedsAWeek() {
        let dayOld = now.addingTimeInterval(-LeftoverFiles.oldPartInterval - 1)
        let files = [package("a.pmtiles.part", dayOld, bytes: 500), package("b.pmtiles", dayOld, bytes: 700)]
        XCTAssertEqual(LeftoverFiles.count(photos: [], packages: files, namedPaths: [], texts: [], now: now), LeftoverReport(count: 1, bytes: 500))
    }

    func testAPackageARowNamesIsNotCounted() {
        XCTAssertEqual(LeftoverFiles.count(photos: [], packages: [package("a.pmtiles")], namedPaths: ["/p/c1/a.pmtiles"], texts: [], now: now),
                       LeftoverReport(count: 0, bytes: 0))
    }

    /// A failed read gives "not counted" (nil), never a smaller number.
    func testScanGivesNilWhenTheDatabaseCannotBeRead() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("leftover-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir.appendingPathComponent("blobs"), withIntermediateDirectories: true)
        let db = try FieldDatabase()
        try db.queue.close()
        let report = await LeftoverFiles.scan(db: db, supportDir: dir)
        XCTAssertNil(report)
    }

    /// The real folders: a rowless old file is counted, one a row names is not, and nothing is removed.
    func testScanCountsOnlyRowlessOldFilesAndRemovesNothing() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("leftover-\(UUID().uuidString)")
        let blobs = dir.appendingPathComponent("blobs")
        try FileManager.default.createDirectory(at: blobs, withIntermediateDirectories: true)
        let stray = blobs.appendingPathComponent("stray"), young = blobs.appendingPathComponent("young")
        try Data(count: 10).write(to: stray); try Data(count: 10).write(to: young)
        let old = Date().addingTimeInterval(-LeftoverFiles.oldInterval - 60)
        try FileManager.default.setAttributes([.modificationDate: old], ofItemAtPath: stray.path)
        let db = try FieldDatabase()
        let report = await LeftoverFiles.scan(db: db, supportDir: dir)
        XCTAssertEqual(report, LeftoverReport(count: 1, bytes: 10))
        XCTAssertTrue(FileManager.default.fileExists(atPath: stray.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: young.path))
    }
}
