// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class CachedCopyOwnerTests: XCTestCase {
    private let one = AccountScope(userId: "u1", portal: "https://p.example")
    private let two = AccountScope(userId: "u2", portal: "https://p.example")

    private func collection(owner: String?, downloaded: Bool = true) -> CollectionRecord {
        CollectionRecord(id: "c1", title: "Survey", mapId: "m", dataJson: "{}",
                         downloadedAt: downloaded ? "2026-12-01T00:00:00Z" : nil, ownerUserId: owner, portal: "https://p.example")
    }

    func testCachedRecordsAndParentsAreReadOnlyFromTheAccountsOwnDownloadedCopy() {
        XCTAssertTrue(one.hasDownloadedCopy(collection(owner: "u1")))
        // Another person's copy: its records are not shown here and its parents are never linked to a new record.
        XCTAssertFalse(two.hasDownloadedCopy(collection(owner: "u1")))
        XCTAssertFalse(one.hasDownloadedCopy(collection(owner: nil)))
        XCTAssertFalse(one.hasDownloadedCopy(collection(owner: "u1", downloaded: false)))
        XCTAssertFalse(one.hasDownloadedCopy(nil))
    }

    func testWhatAPersonMayDoIsKeptPerPerson() async throws {
        let db = try FieldDatabase()
        try await db.upsert(collection(owner: "u1"))
        let mine = CollectionFieldAccess(layers: [LayerFieldAccess(dataLayerId: "dl", layerKey: "k", canAdd: true, canEdit: true, canDelete: false, editRows: "all")])
        try await db.upsert(FormRecord(id: CollectionFieldAccess.key("c1", scope: one), schemaJson: mine.encoded, requiredEngineVersion: nil, cachedAt: "now"))
        let own = await CollectionFieldAccess.load(db: db, collectionId: "c1", scope: one)
        XCTAssertEqual(own?.entry(dataLayerId: "dl", layerKey: "k")?.canEdit, true)
        let other = await CollectionFieldAccess.load(db: db, collectionId: "c1", scope: two)
        XCTAssertNil(other, "another person's rights are never applied to this one")
        let nobody = await CollectionFieldAccess.load(db: db, collectionId: "c1", scope: nil)
        XCTAssertNil(nobody)
    }

    func testAnEntryFromBeforeIsReadOnlyForWhoDownloadedTheCollection() async throws {
        let db = try FieldDatabase()
        try await db.upsert(collection(owner: "u1"))
        let old = CollectionFieldAccess(layers: [LayerFieldAccess(dataLayerId: "dl", layerKey: "k", canAdd: true, canEdit: false, canDelete: false, editRows: "all")])
        try await db.upsert(FormRecord(id: CollectionFieldAccess.key("c1"), schemaJson: old.encoded, requiredEngineVersion: nil, cachedAt: "now"))
        let owner = await CollectionFieldAccess.load(db: db, collectionId: "c1", scope: one)
        XCTAssertNotNil(owner)
        let other = await CollectionFieldAccess.load(db: db, collectionId: "c1", scope: two)
        XCTAssertNil(other)
    }
}
