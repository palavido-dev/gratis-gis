// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// The "Save unsent records to a file" zip: same layout as the web and Android copies, readable by the portal import.
final class RescueFileTests: XCTestCase {
    private let gid = "11111111-1111-1111-1111-111111111111"
    private let day = Date(timeIntervalSince1970: 1_797_692_400) // 2026-12-19T15:00:00Z

    private func queueRow(queuedAt: String = "2026-12-01T10:00:00Z") -> QueueRecord {
        QueueRecord(id: "q1", collectionId: "dc-1", op: "insert", dataLayerId: "dl-1", layerKey: "points", globalId: gid,
                    geometryJson: #"{"type":"Point","coordinates":[-80.1,35.2]}"#, propertiesJson: #"{"note":"hydrant"}"#,
                    queuedAt: queuedAt, schemaHash: "abc", syncStatus: "pending", failureJson: #"{"code":"sync.networkUnavailable"}"#,
                    lastAttemptAt: nil, retryCount: 2, ownerUserId: "u1", baseObservationId: nil, conflictCurrentJson: nil,
                    portal: "p", mayHaveReachedServer: false, label: nil)
    }

    private func blob(_ id: String = "b1") -> BlobRecord {
        BlobRecord(id: id, collectionId: "dc-1", dataLayerId: "dl-1", layerKey: "points", globalId: gid, fieldKey: nil,
                   fileName: "hydrant.jpg", mimeType: "image/jpeg", sizeBytes: 3, capturedAt: "2026-12-01T10:00:00Z",
                   ownerUserId: "u1", portal: "p")
    }

    private func read(_ zip: Data) throws -> [String: Data] {
        func u16(_ o: Int) -> Int { Int(zip[o]) | Int(zip[o + 1]) << 8 }
        func u32(_ o: Int) -> Int { u16(o) | u16(o + 2) << 16 }
        var eocd = zip.count - 22
        while eocd >= 0 && u32(eocd) != 0x06054b50 { eocd -= 1 }
        XCTAssertGreaterThanOrEqual(eocd, 0)
        let count = u16(eocd + 10)
        var at = u32(eocd + 16)
        var out: [String: Data] = [:]
        for _ in 0..<count {
            XCTAssertEqual(u32(at), 0x02014b50)
            let crc = UInt32(u32(at + 16)), size = u32(at + 24), nameLen = u16(at + 28), offset = u32(at + 42)
            let name = String(decoding: zip[(at + 46)..<(at + 46 + nameLen)], as: UTF8.self)
            XCTAssertEqual(u32(offset), 0x04034b50)
            let dataStart = offset + 30 + u16(offset + 26) + u16(offset + 28)
            let data = zip[dataStart..<(dataStart + size)]
            XCTAssertEqual(ZipStoreWriter.crc32(0, Data(data)), crc, "bad checksum for \(name)")
            out[name] = Data(data)
            at += 46 + nameLen
        }
        return out
    }

    func testZipHoldsTheManifestAndThePhotoBytes() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("rescue-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        try Data([1, 2, 3]).write(to: dir.appendingPathComponent("b1"))
        let input = RescueFile.Input(collectionId: "dc-1", title: "Maple Street", userId: "ada", exportedAt: day, rows: [queueRow()], blobs: [blob(), blob("gone")])
        let out = dir.appendingPathComponent("copy.zip")
        try RescueFile.write(input, to: out) { dir.appendingPathComponent($0) }
        let entries = try read(Data(contentsOf: out))
        XCTAssertNotNil(entries["README.txt"])
        XCTAssertEqual(entries["files/b1/hydrant.jpg"], Data([1, 2, 3]))
        XCTAssertNil(entries["files/gone/hydrant.jpg"], "a file whose bytes are gone is left out, not listed")
        let manifest = try XCTUnwrap(JSONValue.parse(String(decoding: try XCTUnwrap(entries["pending-edits.json"]), as: UTF8.self)))
        XCTAssertEqual(manifest["kind"]?.stringValue, "gratisgis-offline-recovery")
        XCTAssertEqual(manifest["dataCollectionId"]?.stringValue, "dc-1")
        guard case .array(let records)? = manifest["records"], case .array(let files)? = manifest["files"] else { return XCTFail("no lists") }
        XCTAssertEqual(records.count, 1)
        XCTAssertEqual(records[0]["globalId"]?.stringValue, gid)
        XCTAssertEqual(records[0]["geometry"]?["type"]?.stringValue, "Point")
        XCTAssertEqual(files.count, 1)
        XCTAssertEqual(files[0]["path"]?.stringValue, "files/b1/hydrant.jpg")
        XCTAssertEqual(files[0]["dataLayerId"]?.stringValue, "dl-1")
    }

    /// The manifest the web import and the Android writer are checked against: one file, three writers.
    func testManifestMatchesTheSharedFixture() throws {
        func q(_ id: String, _ op: String, _ gid: String, _ geometry: String?, _ props: String, _ at: String, _ status: String, _ failure: String?, _ base: String?) -> QueueRecord {
            QueueRecord(id: id, collectionId: "dc-1", op: op, dataLayerId: "dl-1", layerKey: "points", globalId: gid, geometryJson: geometry,
                        propertiesJson: props, queuedAt: at, schemaHash: "abc", syncStatus: status, failureJson: failure, lastAttemptAt: nil,
                        retryCount: nil, ownerUserId: "u1", baseObservationId: base, conflictCurrentJson: nil, portal: "p",
                        mayHaveReachedServer: false, label: nil)
        }
        func b(_ id: String, _ gid: String, _ key: String?, _ name: String, _ at: String) -> BlobRecord {
            BlobRecord(id: id, collectionId: "dc-1", dataLayerId: "dl-1", layerKey: "points", globalId: gid, fieldKey: key, fileName: name,
                       mimeType: "image/jpeg", sizeBytes: 3, capturedAt: at, ownerUserId: "u1", portal: "p")
        }
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("rescue-fixture-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let blobs = [
            b("b1", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "photos", "a.jpg", "2026-12-01T10:00:00Z"),
            b("b2", "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", nil, "b.jpg", "2026-12-01T10:05:00Z"),
            b("b3", "dddddddd-dddd-dddd-dddd-dddddddddddd", "photos", "z.jpg", "2026-12-01T09:00:00Z"),
        ]
        for blob in blobs { try Data([1, 2, 3]).write(to: dir.appendingPathComponent(blob.id)) }
        let rows = [
            q("q1", "insert", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", #"{"type":"Point","coordinates":[-80.1,35.2]}"#, #"{"note":"hydrant"}"#, "2026-12-01T10:00:00Z", "pending", #"{"code":"sync.networkUnavailable"}"#, nil),
            q("q2", "insert", "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", #"{"type":"Point","coordinates":[-80.2,35.3]}"#, #"{"name":"Oak"}"#, "2026-12-01T10:05:00Z", "pending", nil, nil),
            q("q3", "update", "cccccccc-cccc-cccc-cccc-cccccccccccc", nil, #"{"note":"fixed"}"#, "2026-12-01T10:10:00Z", "failed", nil, "obs-9"),
        ]
        let exportedAt = ISO8601DateFormatter().date(from: "2026-12-19T15:00:00Z")!
        let input = RescueFile.Input(collectionId: "dc-1", title: "Maple Street", userId: "ada", exportedAt: exportedAt, rows: rows, blobs: blobs)
        let actual = RescueFile.manifest(input, files: RescueFile.rescued(blobs) { dir.appendingPathComponent($0) })
        // #filePath is this file in the checkout: clients/ios/GratisFieldTests/RescueFileTests.swift
        let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("rescue-fixture/pending-edits.json")
        let expected = try XCTUnwrap(JSONValue.parse(String(contentsOf: fixture, encoding: .utf8)))
        XCTAssertEqual(actual, expected)
    }

    func testCrcMatchesTheKnownValue() {
        XCTAssertEqual(ZipStoreWriter.crc32(0, Data("123456789".utf8)), 0xCBF43926)
    }

    func testACollectionThatIsGoneIsNamedInWordsAndNotByItsId() {
        XCTAssertEqual(RescueFile.title(for: nil), "Removed collection")
        XCTAssertEqual(RescueFile.title(for: "  "), "Removed collection")
        XCTAssertEqual(RescueFile.title(for: "Maple Street"), "Maple Street")
        XCTAssertEqual(RescueFile.fileName(title: RescueFile.title(for: nil), userId: "ada", exportedAt: day), "pending-removed-collection-ada-2026-12-19.zip")
    }

    func testANameThatIsTakenGetsANumberSoNoFileReplacesAnother() {
        var used = Set<String>()
        XCTAssertEqual(RescueFile.uniqueName("pending-a-ada-2026-12-19.zip", used: &used), "pending-a-ada-2026-12-19.zip")
        XCTAssertEqual(RescueFile.uniqueName("pending-a-ada-2026-12-19.zip", used: &used), "pending-a-ada-2026-12-19-2.zip")
        XCTAssertEqual(RescueFile.uniqueName("pending-a-ada-2026-12-19.zip", used: &used), "pending-a-ada-2026-12-19-3.zip")
        XCTAssertEqual(RescueFile.uniqueName("pending-b-ada-2026-12-19.zip", used: &used), "pending-b-ada-2026-12-19.zip")
    }

    func testFileNameIsReadableAndSafe() {
        XCTAssertEqual(RescueFile.fileName(title: "Maple Street", userId: "ada", exportedAt: day), "pending-maple-street-ada-2026-12-19.zip")
        XCTAssertEqual(RescueFile.safeName("..", fallback: "file"), "file")
        XCTAssertEqual(RescueFile.safeName("a/b.png", fallback: "file"), "a_b.png")
    }

    func testTheOfferAppearsOnlyAfterSomethingHasWaitedAWhile() {
        let now = ISO8601DateFormatter().date(from: "2026-12-01T12:00:00Z")!
        func row(_ queued: String) -> OutboxRow {
            OutboxRow(id: "r", collectionId: "dc-1", layerLabel: "L", op: "insert", status: .waiting, reason: nil, queuedAt: queued, shortId: "abc123")
        }
        XCTAssertFalse(RescueFile.offer(rows: [row("2026-12-01T11:50:00Z")], fileTimes: [], now: now))
        XCTAssertTrue(RescueFile.offer(rows: [row("2026-12-01T10:00:00Z")], fileTimes: [], now: now))
        XCTAssertTrue(RescueFile.offer(rows: [], fileTimes: ["2026-12-01T09:00:00Z"], now: now))
        XCTAssertFalse(RescueFile.offer(rows: [], fileTimes: [], now: now))
    }

    func testABareStatusIsPutInPlainWords() {
        XCTAssertEqual(StatusKind("401"), .signIn)
        XCTAssertEqual(StatusKind("403"), .forbidden)
        XCTAssertEqual(StatusKind("413"), .tooLarge)
        XCTAssertEqual(StatusKind("503"), .server)
        XCTAssertEqual(StatusKind("422"), .other)
        XCTAssertEqual(StatusKind(nil), .other)
    }
}
