// SPDX-License-Identifier: AGPL-3.0-or-later
import GRDB
import XCTest
@testable import GratisField

final class ClipFingerprintMigrationTests: XCTestCase {
    func testAnExistingLayerKeepsItsCursorAndGainsAnEmptyFingerprint() throws {
        let q = try DatabaseQueue()
        try FieldDatabase.migrator.migrate(q, upTo: "v7-lowercase-global-ids")
        try q.write { db in
            try db.execute(sql: "INSERT INTO layer (collectionId, dataLayerId, layerKey, label, geometryType, fieldsJson, schemaHash, editingPolicy, addable, boundFormItemId, syncVersion, syncBboxJson, attachmentsEnabled) VALUES ('c','d','k','L',NULL,'[]','h','open',1,NULL,42,NULL,1)")
        }
        try FieldDatabase.migrator.migrate(q)
        try q.read { db in
            let layer = try XCTUnwrap(try LayerRecord.fetchOne(db))
            XCTAssertEqual(layer.syncVersion, 42)
            XCTAssertNil(layer.syncClipFingerprint)
        }
    }
}
