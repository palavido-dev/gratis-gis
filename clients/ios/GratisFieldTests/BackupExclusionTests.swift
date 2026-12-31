// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class BackupExclusionTests: XCTestCase {
    private func temp() -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("move-\(UUID().uuidString)", isDirectory: true)
    }

    func testAFolderAnOlderBuildLeftBehindMovesInWithItsFiles() throws {
        let fm = FileManager.default
        let base = temp()
        defer { try? fm.removeItem(at: base) }
        let old = base.appendingPathComponent("old/networks", isDirectory: true)
        let target = base.appendingPathComponent("GratisGIS/networks", isDirectory: true)
        try fm.createDirectory(at: old, withIntermediateDirectories: true)
        try fm.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("a".utf8).write(to: old.appendingPathComponent("one.ndjson"))
        FieldDatabase.moveContents(of: old, into: target)
        XCTAssertFalse(fm.fileExists(atPath: old.path))
        XCTAssertEqual(try Data(contentsOf: target.appendingPathComponent("one.ndjson")), Data("a".utf8))
    }

    func testWhenBothFoldersExistNothingIsLostAndTheNewerFileWins() throws {
        let fm = FileManager.default
        let base = temp()
        defer { try? fm.removeItem(at: base) }
        let old = base.appendingPathComponent("old", isDirectory: true)
        let target = base.appendingPathComponent("new", isDirectory: true)
        try fm.createDirectory(at: old, withIntermediateDirectories: true)
        try fm.createDirectory(at: target, withIntermediateDirectories: true)
        try Data("old-only".utf8).write(to: old.appendingPathComponent("a"))
        try Data("old-shared".utf8).write(to: old.appendingPathComponent("b"))
        try Data("new-shared".utf8).write(to: target.appendingPathComponent("b"))
        FieldDatabase.moveContents(of: old, into: target)
        XCTAssertEqual(try String(contentsOf: target.appendingPathComponent("a")), "old-only")
        XCTAssertEqual(try String(contentsOf: target.appendingPathComponent("b")), "new-shared")
        XCTAssertEqual(try String(contentsOf: target.appendingPathComponent("b.moved-1")), "old-shared", "a different old file is kept beside it")
        try fm.createDirectory(at: old, withIntermediateDirectories: true)
        try Data("same".utf8).write(to: old.appendingPathComponent("c"))
        try Data("same".utf8).write(to: target.appendingPathComponent("c"))
        try Data("again".utf8).write(to: old.appendingPathComponent("c2"))
        FieldDatabase.moveContents(of: old, into: target)
        XCTAssertFalse(fm.fileExists(atPath: old.path), "nothing is left in the old folder")
        XCTAssertFalse(fm.fileExists(atPath: target.appendingPathComponent("c.moved-1").path), "an identical file is not kept twice")
    }

    func testTheSupportFolderIsKeptOutOfBackups() throws {
        let dir = try FieldDatabase.supportDirectory()
        let values = try dir.resourceValues(forKeys: [.isExcludedFromBackupKey])
        XCTAssertEqual(values.isExcludedFromBackup, true)
        XCTAssertTrue(FieldDatabase.dataFolder(named: "networks").path.hasPrefix(dir.path))
    }
}
