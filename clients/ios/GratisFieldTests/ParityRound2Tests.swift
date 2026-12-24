// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
import GRDB
@testable import GratisField

/// The second round of parity with Android: words and numbers that both apps must give alike.
final class ParityRound2Tests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://p.example")

    func testTheSignOutWordsCountTheUnsentEdits() {
        XCTAssertEqual(SignOutCopy.body(unsent: 0), String(localized: "signout_body"))
        XCTAssertTrue(SignOutCopy.body(unsent: 1).hasPrefix("1 edit is not sent yet"))
        XCTAssertTrue(SignOutCopy.body(unsent: 3).hasPrefix("3 edits are not sent yet"))
        XCTAssertTrue(SignOutCopy.body(unsent: 0, drafts: 2).hasSuffix("2 drafts are not finished. They stay on this phone, under this account."))
        XCTAssertTrue(SignOutCopy.body(unsent: 1, drafts: 1).hasSuffix("1 draft is not finished. It stays on this phone, under this account."))
        XCTAssertTrue(SignOutCopy.hint(unsent: 1).hasPrefix("1 edit is still waiting"))
        XCTAssertTrue(SignOutCopy.hint(unsent: 2).hasPrefix("2 edits are still waiting"))
    }

    func testTheGpsChipNamesTheReceiverAfterTheAccuracyAndTheWord() {
        XCTAssertEqual(CaptureOverlay.accuracyLine(accuracy: 0.02, receiver: "Arrow Gold"), "\u{00B1}0.02 m \u{00B7} Excellent \u{00B7} Arrow Gold")
        XCTAssertEqual(CaptureOverlay.accuracyLine(accuracy: 7.4, receiver: nil), "GPS \u{00B1}7.4 m \u{00B7} Good")
        XCTAssertEqual(CaptureOverlay.accuracyLine(accuracy: 30, receiver: ""), "GPS \u{00B1}30 m \u{00B7} Fair")
    }

    func testAGalleryPickIsCappedAtFiftyAndByWhatTheQuestionHasRoomFor() {
        XCTAssertEqual(PhotoQuestionView.pickLimit(remaining: nil), 50)
        XCTAssertEqual(PhotoQuestionView.pickLimit(remaining: 200), 50)
        XCTAssertEqual(PhotoQuestionView.pickLimit(remaining: 3), 3)
    }

    func testTheRetryWaitStartsAtThirtySecondsAndDoublesToACap() {
        XCTAssertEqual(RetryBackoff.delay(attempt: 0), 30)
        XCTAssertEqual(RetryBackoff.delay(attempt: 1), 60)
        XCTAssertEqual(RetryBackoff.delay(attempt: 3), 240)
        XCTAssertEqual(RetryBackoff.delay(attempt: 40), 5 * 3600)
    }

    private func row(_ id: String, collection: String = "c1", status: String = "pending", owner: String = "u1", at: String,
                     failure: String? = nil, tries: Int? = nil) -> QueueRecord {
        QueueRecord(id: id, collectionId: collection, op: "insert", dataLayerId: "d1", layerKey: "points", globalId: "g-\(id)",
                    geometryJson: #"{"type":"Point","coordinates":[1,2]}"#, propertiesJson: #"{"secret":"value"}"#, queuedAt: at,
                    schemaHash: "h", syncStatus: status, failureJson: failure, lastAttemptAt: nil, retryCount: tries,
                    ownerUserId: owner, baseObservationId: nil, conflictCurrentJson: nil, portal: "https://p.example")
    }

    private func collection(_ id: String, owner: String = "u1") -> CollectionRecord {
        CollectionRecord(id: id, title: id, mapId: "m", dataJson: "{}", downloadedAt: "2026-12-01T00:00:00Z", ownerUserId: owner, portal: "https://p.example")
    }

    func testTheManifestHoldsOnlyThisAccountsUnsentRowsAndNoRecordData() {
        let body = QueueManifest.build(
            deviceFingerprint: "fp-12345678", scope: scope,
            collections: [collection("c2"), collection("c1"), collection("other", owner: "u2")],
            queue: [row("a", at: "2026-12-02T00:00:00Z"),
                    row("b", status: "syncing", at: "2026-12-01T00:00:00Z"),
                    row("c", status: "rejected", at: "2026-12-03T00:00:00Z", failure: #"{"code":"refused"}"#, tries: 4),
                    row("d", status: "synced", at: "2026-12-01T00:00:00Z"),
                    row("e", owner: "u2", at: "2026-12-01T00:00:00Z")],
            userAgent: "GratisGIS Field/1.4.0 (iOS 18; iPhone)")
        XCTAssertEqual(body["deviceFingerprint"]?.stringValue, "fp-12345678")
        let entries = body["manifest"]?.arrayValue ?? []
        XCTAssertEqual(entries.compactMap { $0["dataCollectionId"]?.stringValue }, ["c1", "c2"])
        let records = entries[0]["queuedRecords"]?.arrayValue ?? []
        // Oldest first; a sent row and another account's row are left out; a mid-flight row reads as pending.
        XCTAssertEqual(records.compactMap { $0["id"]?.stringValue }, ["b", "a", "c"])
        XCTAssertEqual(records.compactMap { $0["status"]?.stringValue }, ["pending", "pending", "rejected"])
        XCTAssertEqual(records[2]["lastError"]?["code"]?.stringValue, "refused")
        XCTAssertEqual(records[2]["attempts"]?.doubleValue, 4)
        XCTAssertFalse(body.jsonString.contains("secret"))
        XCTAssertFalse(body.jsonString.contains("coordinates"))
    }

    func testTheManifestKeepsTheOldest200RowsOfACollection() {
        let rows = (0..<250).map { row(String(format: "r%03d", $0), at: String(format: "2026-12-01T00:%02d:%02dZ", $0 / 60, $0 % 60)) }
        let body = QueueManifest.build(deviceFingerprint: "fp-12345678", scope: scope, collections: [collection("c1")], queue: rows, userAgent: nil)
        let records = body["manifest"]?.arrayValue?.first?["queuedRecords"]?.arrayValue ?? []
        XCTAssertEqual(records.count, 200)
        XCTAssertEqual(records.first?["id"]?.stringValue, "r000")
    }

    func testTheDeviceFingerprintIsMadeOnceAndKept() {
        let defaults = UserDefaults(suiteName: "queue-manifest-test")!
        defaults.removePersistentDomain(forName: "queue-manifest-test")
        let first = QueueManifest.deviceFingerprint(defaults)
        XCTAssertGreaterThanOrEqual(first.count, 8)
        XCTAssertEqual(QueueManifest.deviceFingerprint(defaults), first)
    }
}

/// The notices that ship with the app.
final class LicenseNoticeTests: XCTestCase {
    func testTheMapLibreNoticesCarryTheBundledCppLibrariesAsWellAsTheBsdText() {
        let text = LicenseTexts.maplibre
        XCTAssertTrue(text.contains("MapLibre contributors"))
        XCTAssertTrue(text.contains("Boost Software License"))
        XCTAssertTrue(text.contains("libcurl"))
        XCTAssertTrue(text.contains("OpenSSL"))
        XCTAssertGreaterThan(text.count, 50_000)
    }

    func testEveryAcknowledgementShowsATextAndNoticeLine() {
        for item in AboutScreen.acknowledgements {
            XCTAssertFalse(item.text.isEmpty, item.name)
            XCTAssertFalse(item.notice.isEmpty, item.name)
        }
    }
}

/// Related records of a collection that is not downloaded come from the portal's summary, with this phone's unsent ones on top.
final class LiveRelatedTests: XCTestCase {
    private let link = RelatedLink(dataLayerId: "d1", childLayerKey: "visits", parentLayerKey: "sites", fkColumn: "site_id", recordName: "visit",
                                   label: "Visits")

    private func queued(_ id: String, op: String = "insert", site: String = "S1") -> QueueRecord {
        QueueRecord(id: "q-\(id)", collectionId: "c1", op: op, dataLayerId: "d1", layerKey: "visits", globalId: id, geometryJson: nil,
                    propertiesJson: #"{"site_id":"\#(site)"}"#, queuedAt: "2026-12-02T00:00:00Z", schemaHash: "h", syncStatus: "pending",
                    failureJson: nil, lastAttemptAt: nil, retryCount: nil, ownerUserId: "u1", baseObservationId: nil,
                    conflictCurrentJson: nil, portal: "https://p.example")
    }

    private func entry(_ json: String) -> JSONValue { JSONValue.parse(json) ?? .null }

    func testThePortalsRowsAndCountAreShownWithThisPhonesUnsentOnesAdded() {
        let e = entry(#"{"layerId":"visits","count":11,"countCapped":true,"canAdd":true,"latest":[{"id":"v1","properties":{"site_id":"S1"}},{"id":"v2","properties":{"site_id":"S1"}}]}"#)
        let built = LiveRelated.build(entry: e, queued: [queued("v3")], link: link, parentId: "S1")
        XCTAssertEqual(Set(built.rows.map(\.globalId)), ["v1", "v2", "v3"])
        XCTAssertEqual(built.rows.filter(\.pending).map(\.globalId), ["v3"])
        XCTAssertEqual(built.portalCount, 11)
        XCTAssertTrue(built.capped)
        let card = RelatedCard(link: link, rows: built.rows.map { RelatedCardRow(globalId: $0.globalId, title: "t", subtitle: nil, pending: $0.pending) },
                               canAdd: true, portalCount: built.portalCount, capped: built.capped)
        XCTAssertEqual(card.countText, "12+")
    }

    func testAnUnsentRowForAnotherParentAndADeletedRowAreLeftOut() {
        let e = entry(#"{"layerId":"visits","count":2,"latest":[{"id":"v1","properties":{}},{"id":"v2","properties":{}}]}"#)
        let built = LiveRelated.build(entry: e, queued: [queued("v9", site: "S2"), queued("v1", op: "delete")], link: link, parentId: "S1")
        XCTAssertEqual(built.rows.map(\.globalId), ["v2"])
        XCTAssertTrue(built.canAdd)
    }

    func testASummaryThatCannotBeReadShowsOnlyTheUnsentRows() {
        let built = LiveRelated.build(entry: .object([:]), queued: [queued("v3")], link: link, parentId: "S1")
        XCTAssertEqual(built.rows.map(\.globalId), ["v3"])
        XCTAssertEqual(built.portalCount, 0)
    }
}

/// What sign-out and Account call "edits still to send".
final class UnsentTotalTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://p.example")

    private func photo(_ db: Database, id: String, globalId: String, state: String, owner: String = "u1") throws {
        try db.execute(sql: """
            INSERT INTO blob (id, collectionId, dataLayerId, layerKey, globalId, fieldKey, fileName, mimeType, sizeBytes, capturedAt, ownerUserId, portal, state, retryCount)
            VALUES (?, 'c', 'd', 'main', ?, 'photo', 'a.jpg', 'image/jpeg', 3, '2026-12-01T00:00:00Z', ?, 'https://p.example', ?, 0)
            """, arguments: [id, globalId, owner, state])
    }

    func testARecordAlreadySentWhosePhotosAreStillWaitingCountsOnceAndTheRestDoNot() throws {
        let q = try DatabaseQueue()
        try FieldDatabase.migrator.migrate(q)
        try q.write { db in
            try db.execute(sql: """
                INSERT INTO queue (id, collectionId, op, dataLayerId, layerKey, globalId, propertiesJson, queuedAt, schemaHash, syncStatus, ownerUserId, portal, mayHaveReachedServer)
                VALUES ('q1', 'c', 'insert', 'd', 'main', 'queued-record', '{}', '2026-12-01T00:00:00Z', 'h', 'pending', 'u1', 'https://p.example', 0)
                """)
            // The queued record's own photo is part of it; a sent record's two photos are one item; held, rejected and
            // another account's photos are not waiting to go.
            try photo(db, id: "p1", globalId: "queued-record", state: "pending")
            try photo(db, id: "p2", globalId: "sent-record", state: "pending")
            try photo(db, id: "p3", globalId: "sent-record", state: "failed")
            try photo(db, id: "p4", globalId: "held-record", state: "held")
            try photo(db, id: "p5", globalId: "refused-record", state: "rejected")
            try photo(db, id: "p6", globalId: "their-record", state: "pending", owner: "u2")
            // A photo an insert attempt took with it counts too, once for its record.
            try photo(db, id: "p7", globalId: "half-sent-record", state: "insert-sent")
            try photo(db, id: "p8", globalId: "half-sent-record", state: "insert-sent")
            XCTAssertEqual(try UnsentCounts.unsentTotal(db, scope: scope), 3)
        }
    }

    func testTheStorageUsageAddsUpTheFilesInAFolder() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("usage-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: dir.appendingPathComponent("sub"), withIntermediateDirectories: true)
        try Data(count: 5000).write(to: dir.appendingPathComponent("a"))
        try Data(count: 7000).write(to: dir.appendingPathComponent("sub/b"))
        XCTAssertGreaterThanOrEqual(QueueManifest.storageUsage(dir), 12000)
    }
}
