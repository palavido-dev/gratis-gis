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
}
