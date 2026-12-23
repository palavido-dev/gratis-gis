// SPDX-License-Identifier: AGPL-3.0-or-later
import GRDB
import XCTest
@testable import GratisField

final class LowercaseIdsTests: XCTestCase {
    private let upper = "68505102-59D2-41AC-AAB3-304243E556FA"
    private var lower: String { upper.lowercased() }

    func testARecordQueuedInCapitalsAndItsPhotosAreNamedInLowerCaseAfterTheUpgrade() throws {
        let q = try DatabaseQueue()
        try FieldDatabase.migrator.migrate(q)
        try q.write { db in
            try db.execute(sql: "INSERT INTO queue (id, collectionId, op, dataLayerId, layerKey, globalId, queuedAt, schemaHash, syncStatus, mayHaveReachedServer) VALUES ('q1','c','insert','d','main',?, '2026-12-13T00:00:00Z','h','pending',0)", arguments: [upper])
            try db.execute(sql: "INSERT INTO feature (collectionId, dataLayerId, layerKey, globalId, featureJson, cachedAt) VALUES ('c','d','main',?, '{}', 't')", arguments: [upper])
            try FieldDatabase.lowercaseGlobalIds(db)
            XCTAssertEqual(try String.fetchAll(db, sql: "SELECT globalId FROM queue"), [lower])
            XCTAssertEqual(try String.fetchAll(db, sql: "SELECT globalId FROM feature"), [lower])
        }
    }

    func testACachedCopyWithALowerCaseTwinIsDroppedSoTheRecordShowsOnce() throws {
        let q = try DatabaseQueue()
        try FieldDatabase.migrator.migrate(q)
        try q.write { db in
            for (id, json) in [(upper, "{\"mine\":1}"), (lower, "{\"portal\":1}")] {
                try db.execute(sql: "INSERT INTO feature (collectionId, dataLayerId, layerKey, globalId, featureJson, cachedAt) VALUES ('c','d','main',?,?, 't')", arguments: [id, json])
            }
            try FieldDatabase.lowercaseGlobalIds(db)
            XCTAssertEqual(try Row.fetchAll(db, sql: "SELECT globalId, featureJson FROM feature").map { [$0["globalId"] as String, $0["featureJson"] as String] },
                           [[lower, "{\"portal\":1}"]])
        }
    }

    func testADraftsFilesSurviveTheUpgradeAndTheLaunchCleanup() throws {
        let q = try DatabaseQueue()
        try FieldDatabase.migrator.migrate(q)
        try q.write { db in
            try db.execute(sql: "INSERT INTO draft (id, collectionId, formId, responseJson, updatedAt) VALUES (?, 'c', 'f', '{}', 't')", arguments: [upper])
            try db.execute(sql: """
                INSERT INTO blob (id, collectionId, dataLayerId, layerKey, globalId, fieldKey, fileName, mimeType, sizeBytes, capturedAt, state, retryCount)
                VALUES ('b1','c','d','main',?, 'report','a.pdf','application/pdf',3,'2026-12-01T00:00:00Z','held',0)
                """, arguments: [upper])
            // Before the upgrade the two spellings were different words, so the cleanup took the file.
            XCTAssertEqual(try FieldDatabase.orphanedFormBlobIds(db, before: "2026-12-10T00:00:00Z"), [])
            try FieldDatabase.lowercaseGlobalIds(db)
            XCTAssertEqual(try String.fetchAll(db, sql: "SELECT id FROM draft"), [lower])
            XCTAssertEqual(try FieldDatabase.orphanedFormBlobIds(db, before: "2026-12-10T00:00:00Z"), [])
            // A file whose draft and queued record are gone is still swept.
            try db.execute(sql: "DELETE FROM draft")
            XCTAssertEqual(try FieldDatabase.orphanedFormBlobIds(db, before: "2026-12-10T00:00:00Z"), ["b1"])
        }
    }

    func testTheCleanupIgnoresCaseEvenWhenTheNamesDisagree() throws {
        let q = try DatabaseQueue()
        try FieldDatabase.migrator.migrate(q)
        try q.write { db in
            try db.execute(sql: "INSERT INTO draft (id, collectionId, formId, responseJson, updatedAt) VALUES (?, 'c', 'f', '{}', 't')", arguments: [lower])
            try db.execute(sql: """
                INSERT INTO blob (id, collectionId, dataLayerId, layerKey, globalId, fieldKey, fileName, mimeType, sizeBytes, capturedAt, state, retryCount)
                VALUES ('b1','c','d','main',?, 'voice','n.m4a','audio/mp4',3,'2026-12-01T00:00:00Z','held',0)
                """, arguments: [upper])
            XCTAssertEqual(try FieldDatabase.orphanedFormBlobIds(db, before: "2026-12-10T00:00:00Z"), [])
        }
    }

    func testTheIdInsideACachedCopyAndAChildsParentLinkAreLoweredToo() throws {
        let q = try DatabaseQueue()
        try FieldDatabase.migrator.migrate(q)
        try q.write { db in
            let feature = "{\"type\":\"Feature\",\"id\":\"\(upper)\",\"properties\":{\"_global_id\":\"\(upper)\",\"name\":\"\(upper)\"}}"
            try db.execute(sql: "INSERT INTO feature (collectionId, dataLayerId, layerKey, globalId, featureJson, cachedAt) VALUES ('c','d','main',?,?, 't')", arguments: [upper, feature])
            let child = "{\"site_id\":\"\(upper)\",\"barcode\":\"ABCDEF\"}"
            try db.execute(sql: "INSERT INTO queue (id, collectionId, op, dataLayerId, layerKey, globalId, propertiesJson, queuedAt, schemaHash, syncStatus, mayHaveReachedServer) VALUES ('q2','c','insert','d','visits','11111111-2222-3333-4444-555555555555',?, 't','h','pending',0)", arguments: [child])
            try FieldDatabase.lowercaseGlobalIds(db)
            let json = try XCTUnwrap(try String.fetchOne(db, sql: "SELECT featureJson FROM feature").flatMap { JSONValue.parse($0) })
            XCTAssertEqual(json["id"]?.stringValue, lower)
            XCTAssertEqual(json["properties"]?["_global_id"]?.stringValue, lower)
            let props = try XCTUnwrap(try String.fetchOne(db, sql: "SELECT propertiesJson FROM queue").flatMap { JSONValue.parse($0) })
            XCTAssertEqual(props["site_id"]?.stringValue, lower)
            XCTAssertEqual(props["barcode"]?.stringValue, "ABCDEF")
        }
    }
}
