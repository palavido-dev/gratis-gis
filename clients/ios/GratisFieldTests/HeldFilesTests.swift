// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// A queued record's files wait on the phone and are not in its stored answers: reading it back, or opening it for an
/// edit, must still show them.
final class HeldFilesTests: XCTestCase {
    private func blob(_ id: String, key: String?, name: String, state: String) -> BlobRecord {
        BlobRecord(id: id, collectionId: "c", dataLayerId: "d", layerKey: "l", globalId: "g", fieldKey: key, fileName: name,
                   mimeType: "application/octet-stream", sizeBytes: 3, capturedAt: "2026-12-13T00:00:00Z", ownerUserId: "u",
                   portal: "p", state: state)
    }

    func testQueuedFilesGroupByQuestionAndSkipHeldAndRejectedAndLayerAttachments() {
        let rows = [
            blob("p1", key: "photos", name: "a.jpg", state: BlobStates.pending),
            blob("v1", key: "voice", name: "note.m4a", state: BlobStates.pending),
            blob("f1", key: "report", name: "repair.pdf", state: BlobStates.insertSent),
            blob("h1", key: "report", name: "unsaved.pdf", state: BlobStates.held),
            blob("r1", key: "photos", name: "bad.jpg", state: BlobStates.rejected),
            blob("l1", key: nil, name: "loose.jpg", state: BlobStates.pending),
        ]
        let held = HeldFiles.from(rows, includeHeld: false)
        XCTAssertEqual(held.ids, ["photos": ["p1"], "voice": ["v1"], "report": ["f1"]])
        XCTAssertEqual(held.names["f1"], "repair.pdf")
        XCTAssertEqual(HeldFiles.from(rows, includeHeld: true).ids["report"], ["f1", "h1"])
    }

    func testMergingKeepsStoredDescriptorsFirstAndAddsIds() {
        let held = HeldFiles(ids: ["photos": ["p1"], "voice": ["v1"]], names: ["p1": "a.jpg", "v1": "note.m4a"])
        let stored: JSONObject = ["photos": .array([.object(["name": .string("old.jpg")])]), "name": .string("Picnic shelter")]
        let merged = held.merged(into: stored)
        XCTAssertEqual(merged["photos"], .array([.object(["name": .string("old.jpg")]), .string("p1")]))
        XCTAssertEqual(merged["voice"], .array([.string("v1")]))
        XCTAssertEqual(merged["name"], .string("Picnic shelter"))
    }

    func testTheReadoutNamesAQueuedVoiceNoteAndFileAndCountsItsPhotos() {
        let schema: JSONObject = JSONValue.parse("""
        {"title":"Amenity","questions":[
          {"id":"photos","type":"photo","label":"Photos"},
          {"id":"voice","type":"audio","label":"Voice note"},
          {"id":"report","type":"file","label":"Vendor repair report"},
          {"id":"sig","type":"signature","label":"Sign-off"}]}
        """)?.objectValue ?? [:]
        let words = ReadoutWords(yes: "Yes", no: "No", notSet: "Not set", photos: { "\($0) photos" })
        let held = HeldFiles(ids: ["photos": ["p1"], "voice": ["v1"], "report": ["f1", "f2"]],
                             names: ["p1": "a.jpg", "v1": "note.m4a", "f1": "one.pdf", "f2": "two.pdf"])
        let rows = FormReadout.rows(questions: FormModelParser.parse(schema).questions, response: held.merged(into: [:]), states: [:], words: words, names: held.names)
        XCTAssertEqual(rows.map { "\($0.id)=\($0.value)" }, ["photos=1 photos", "voice=note.m4a", "report=one.pdf, two.pdf", "sig=Not set"])
    }

    func testAStoredFileReadsByItsName() {
        XCTAssertEqual(FormReadout.fileNames(.array([.object(["name": .string("repair.pdf")])]), [:]), ["repair.pdf"])
        XCTAssertEqual(FormReadout.fileNames(.array([.string("unknown-id")]), [:]), [])
    }

    func testAFailureReasonSaysWhatTheNetworkReported() {
        let reason = OutboxReason(json: QueueDrain.message("sync.networkUnavailableDetail", ["error": "The certificate for this server is invalid."]).jsonString)
        XCTAssertTrue(reason?.text.contains("The certificate for this server is invalid.") ?? false)
        XCTAssertTrue(OutboxReason(json: QueueDrain.message("sync.networkUnavailable", [:]).jsonString)?.text.contains("(") == false)
    }

    func testAChangeIsNamedByTheRecordAndNotByTheFieldItChanged() {
        func queued(_ op: String, _ props: String?) -> QueueRecord {
            QueueRecord(id: "q", collectionId: "c", op: op, dataLayerId: "d", layerKey: "l", globalId: "g", geometryJson: nil, propertiesJson: props,
                        queuedAt: "2026-12-13T10:00:00.000Z", schemaHash: "h", syncStatus: "pending", failureJson: nil, lastAttemptAt: nil, retryCount: nil,
                        ownerUserId: "u", baseObservationId: nil, conflictCurrentJson: nil, portal: "p", mayHaveReachedServer: false)
        }
        let fields = #"[{"name":"amenity_type"},{"name":"notes"}]"#
        let stored = #"{"type":"Feature","properties":{"amenity_type":"Trash can","notes":"old"}}"#
        XCTAssertEqual(OutboxViewModel.title(for: queued("insert", #"{"amenity_type":"Bench"}"#), fieldsJson: fields, storedFeatureJson: nil), "Bench")
        XCTAssertEqual(OutboxViewModel.title(for: queued("update", #"{"notes":"fixed the lid"}"#), fieldsJson: fields, storedFeatureJson: stored), "Trash can")
        XCTAssertEqual(OutboxViewModel.title(for: queued("delete", nil), fieldsJson: fields, storedFeatureJson: stored), "Trash can")
        XCTAssertNil(OutboxViewModel.title(for: queued("delete", nil), fieldsJson: fields, storedFeatureJson: nil))
        // An update the phone holds no record for (a live-map edit) is not named by the fields it changed.
        XCTAssertNil(OutboxViewModel.title(for: queued("update", #"{"notes":"fixed the lid"}"#), fieldsJson: fields, storedFeatureJson: nil))
    }

    @MainActor
    func testALiveEditIsNamedByWhatTheFormRemembered() {
        XCTAssertNil(RecordNames.name(collectionId: "c1", dataLayerId: "d1", layerKey: "l1", globalId: "g1"))
        RecordNames.remember("Trash can", collectionId: "c1", dataLayerId: "d1", layerKey: "l1", globalId: "g1")
        RecordNames.remember(nil, collectionId: "c1", dataLayerId: "d1", layerKey: "l1", globalId: "g2")
        XCTAssertEqual(RecordNames.name(collectionId: "c1", dataLayerId: "d1", layerKey: "l1", globalId: "g1"), "Trash can")
        XCTAssertNil(RecordNames.name(collectionId: "c1", dataLayerId: "d1", layerKey: "l1", globalId: "g2"))
    }

    func testAPlainOfflineReportIsNotShownToThePerson() {
        for detail in ["The Internet connection appears to be offline.", "The operation couldn't be completed. (NSURLErrorDomain error -1009.)", "No route. NSURLErrorDomain error -1018.", "NSURLErrorDomain error -1020."] {
            let reason = OutboxReason(json: QueueDrain.message("sync.networkUnavailableDetail", ["error": detail]).jsonString)
            XCTAssertEqual(reason?.text, OutboxReason(json: QueueDrain.message("sync.networkUnavailable", [:]).jsonString)?.text, detail)
        }
        // These happen while the phone is online and the portal is down or slow, so they stay on the row.
        for detail in ["NSURLErrorDomain error -1001.", "NSURLErrorDomain error -1003.", "Could not connect to the server. (NSURLErrorDomain error -1004.)", "The request timed out."] {
            XCTAssertFalse(OutboxReason.isPlainOffline(detail), detail)
        }
        XCTAssertFalse(OutboxReason.isPlainOffline("The certificate for this server is invalid."))
    }

    func testAFailedPassIsWrittenOnTheWaitingRowsOfThisAccountOnly() async throws {
        let db = try FieldDatabase()
        func row(_ id: String, owner: String, status: String) -> QueueRecord {
            QueueRecord(id: id, collectionId: "c", op: "insert", dataLayerId: "d", layerKey: "l", globalId: id, geometryJson: nil, propertiesJson: "{}",
                        queuedAt: "2026-12-13T10:00:00.000Z", schemaHash: "h", syncStatus: status, failureJson: nil, lastAttemptAt: nil, retryCount: nil,
                        ownerUserId: owner, baseObservationId: nil, conflictCurrentJson: nil, portal: "p", mayHaveReachedServer: false)
        }
        try await db.saveQueueRow(row("mine", owner: "u", status: "pending"))
        try await db.saveQueueRow(row("theirs", owner: "other", status: "pending"))
        try await db.saveQueueRow(row("refused", owner: "u", status: "rejected"))
        try await db.saveQueueRow(row("failed", owner: "u", status: "failed"))
        try await db.noteDrainFailure(collectionId: "c", scope: AccountScope(userId: "u", portal: "p"),
                                      reason: QueueDrain.message("sync.unexpected", ["error": "boom"]).jsonString)
        let rows = try await db.queuedRows(collectionId: "c")
        XCTAssertNotNil(rows.first { $0.id == "mine" }?.failureJson)
        XCTAssertNil(rows.first { $0.id == "theirs" }?.failureJson)
        XCTAssertNil(rows.first { $0.id == "refused" }?.failureJson)
        XCTAssertNil(rows.first { $0.id == "failed" }?.failureJson, "a failed row keeps its own, more specific reason")
    }

    func testAStuckPassIsCutOffButASlowOneThatKeepsMovingIsNot() async throws {
        let fast = try await OutboxTimeout.run(idleSeconds: 5, checkEvery: 0.05) { _ in 42 }
        XCTAssertEqual(fast, 42)
        // Slow overall (0.8 s against a 0.3 s idle limit) but reporting progress all the way: left alone.
        let slow = try await OutboxTimeout.run(idleSeconds: 0.3, checkEvery: 0.05) { progress -> Int in
            for _ in 0..<8 {
                try await Task.sleep(nanoseconds: 100_000_000)
                progress.touch()
            }
            return 7
        }
        XCTAssertEqual(slow, 7)
        do {
            _ = try await OutboxTimeout.run(idleSeconds: 0.2, checkEvery: 0.05) { _ -> Int in
                try await Task.sleep(nanoseconds: 5_000_000_000)
                return 1
            }
            XCTFail("a pass that stops moving must time out")
        } catch is OutboxTimeout.TimedOut {}
    }
}
