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

    func testCrcMatchesTheKnownValue() {
        XCTAssertEqual(ZipStoreWriter.crc32(0, Data("123456789".utf8)), 0xCBF43926)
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
