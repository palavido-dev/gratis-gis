// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class AddressMoveTests: XCTestCase {
    private let old = "https://old.example.org/api"
    private let new = "https://new.example.org/api"

    private func access(add: Bool = false, edit: Bool = false, delete: Bool = false) -> CollectionFieldAccess {
        CollectionFieldAccess(layers: [LayerFieldAccess(dataLayerId: "dl", layerKey: "pts", canAdd: add, canEdit: edit, canDelete: delete, editRows: "own")])
    }

    private func need(_ op: String) -> AddressMove.Needs {
        AddressMove.Needs(writes: [QueuedNeed(dataLayerId: "dl", layerKey: "pts", op: op)], anyWrite: false)
    }

    private func queued(_ id: String, _ collection: String, user: String, portal: String, status: String = "pending") -> QueueRecord {
        QueueRecord(id: id, collectionId: collection, op: "insert", dataLayerId: "dl", layerKey: "pts", globalId: "g-" + id,
                    geometryJson: nil, propertiesJson: "{}", queuedAt: "2026-12-25T10:00:00.000Z", schemaHash: "h", syncStatus: status,
                    failureJson: nil, lastAttemptAt: nil, retryCount: nil, ownerUserId: user, baseObservationId: nil,
                    conflictCurrentJson: nil, portal: portal, mayHaveReachedServer: false)
    }

    func testEachKindOfWriteNeedsItsOwnRight() {
        XCTAssertTrue(AddressMove.permits(access(add: true), need("insert")))
        XCTAssertFalse(AddressMove.permits(access(edit: true), need("insert")))
        XCTAssertTrue(AddressMove.permits(access(edit: true), need("update")))
        XCTAssertFalse(AddressMove.permits(access(add: true), need("update")))
        XCTAssertTrue(AddressMove.permits(access(delete: true), need("delete")))
        XCTAssertFalse(AddressMove.permits(access(add: true, edit: true), need("delete")))
        XCTAssertFalse(AddressMove.permits(access(add: true, edit: true, delete: true), need("merge")), "an unknown kind of write is never allowed")
    }

    func testALayerTheNewAddressDoesNotListFailsAndEveryWriteMustPass() {
        XCTAssertFalse(AddressMove.permits(CollectionFieldAccess(layers: []), need("insert")))
        let both = AddressMove.Needs(writes: [QueuedNeed(dataLayerId: "dl", layerKey: "pts", op: "insert"),
                                              QueuedNeed(dataLayerId: "dl", layerKey: "pts", op: "delete")], anyWrite: false)
        XCTAssertFalse(AddressMove.permits(access(add: true), both))
        XCTAssertTrue(AddressMove.permits(access(add: true, delete: true), both))
        XCTAssertFalse(AddressMove.permits(access(), AddressMove.Needs(writes: [], anyWrite: true)))
        XCTAssertTrue(AddressMove.permits(access(edit: true), AddressMove.Needs(writes: [], anyWrite: true)))
    }

    func testKeptEditsAreFoundByTheirPersonEvenWhenTheAddressHoldsSlashes() {
        let keys = ["editdraft/https://old.example.org/api/u1/c1/dl/pts/g1",
                    "editdraft/https://new.example.org/api/u1/c2/dl/pts/g2",
                    "editdraft/https://old.example.org/api/u2/c3/dl/pts/g3",
                    "editdraft/https://old.example.org/api/u1/c1/dl/pts/g4"]
        XCTAssertEqual(AddressMove.keptEditPairs(keys, userId: "u1", portal: new), [FiledElsewhere(collectionId: "c1", portal: old)])
    }

    func testAMoveRefilesOnlyThatPersonsWorkInThatCollectionAndKeepsEveryId() async throws {
        let db = try FieldDatabase()
        try await db.saveQueueRow(queued("q1", "c1", user: "u1", portal: old))
        try await db.saveQueueRow(queued("q2", "c2", user: "u1", portal: old))
        try await db.saveQueueRow(queued("q3", "c1", user: "u2", portal: old))
        try await db.saveQueueRow(queued("q4", "c1", user: "u1", portal: "https://elsewhere.example.org/api"))
        let kept = EditDraft.prefix(scope: AccountScope(userId: "u1", portal: old), collectionId: "c1") + "dl/pts/g1"
        try await db.upsert(FormRecord(id: kept, schemaJson: "{}", requiredEngineVersion: nil, cachedAt: "2026-12-25T10:00:00.000Z"))

        let filed = Set(try await db.filedElsewhere(userId: "u1", portal: new))
        XCTAssertEqual(filed, [FiledElsewhere(collectionId: "c1", portal: old), FiledElsewhere(collectionId: "c2", portal: old),
                               FiledElsewhere(collectionId: "c1", portal: "https://elsewhere.example.org/api")])

        let moved1 = try await db.moveWork(userId: "u1", from: old, to: new, collectionId: "c1", nowMs: now)
        XCTAssertTrue(moved1)

        let after = try await db.queuedRows(collectionId: "c1") + (try await db.queuedRows(collectionId: "c2"))
        func row(_ id: String) -> QueueRecord? { after.first { $0.id == id } }
        XCTAssertEqual(row("q1")?.portal, new)
        XCTAssertEqual(row("q2")?.portal, old, "another collection stays")
        XCTAssertEqual(row("q3")?.portal, old, "another person's work stays")
        XCTAssertEqual(row("q4")?.portal, "https://elsewhere.example.org/api", "work under a third address stays")
        XCTAssertEqual(row("q1")?.globalId, "g-q1", "the ids a resend is recognized by are as they were")
        let nobody = try await db.form(id: kept)
        XCTAssertNil(nobody)
        let moved = try await db.form(id: EditDraft.prefix(scope: AccountScope(userId: "u1", portal: new), collectionId: "c1") + "dl/pts/g1")
        XCTAssertNotNil(moved)
    }

    private let now: Double = 1_800_000_000_000

    private func stamp(msAgo: Double) -> String { SubmissionRecord.stamp(Date(timeIntervalSince1970: (now - msAgo) / 1000)) }

    func testAWriteBeingSentNowKeepsItsCollectionButAnAbandonedClaimCanMove() async throws {
        let db = try FieldDatabase()
        var row = queued("q1", "c1", user: "u1", portal: old, status: "syncing")
        row.lastAttemptAt = stamp(msAgo: 10_000)
        try await db.saveQueueRow(row)
        let sending = try await db.isSending(userId: "u1", from: old, collectionId: "c1", nowMs: now)
        XCTAssertTrue(sending)
        let refused = try await db.moveWork(userId: "u1", from: old, to: new, collectionId: "c1", nowMs: now)
        XCTAssertFalse(refused, "a write that started sending is not moved")

        // The same row after a kill: its claim is old, so it moves and the drain at the new address decides whether it landed.
        row.lastAttemptAt = stamp(msAgo: 600_000)
        row.mayHaveReachedServer = true
        try await db.saveQueueRow(row)
        let stillSending = try await db.isSending(userId: "u1", from: old, collectionId: "c1", nowMs: now)
        XCTAssertFalse(stillSending)
        let moved = try await db.moveWork(userId: "u1", from: old, to: new, collectionId: "c1", nowMs: now)
        XCTAssertTrue(moved)
        let after = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(after.first?.portal, new)
        XCTAssertEqual(after.first?.mayHaveReachedServer, true, "still marked as possibly sent, so it is checked before it is sent again")
        XCTAssertEqual(after.first?.syncStatus, "syncing")
    }

    private func keys() -> (old: String, new: String) {
        (EditDraft.prefix(scope: AccountScope(userId: "u1", portal: old), collectionId: "c1") + "dl/pts/g1",
         EditDraft.prefix(scope: AccountScope(userId: "u1", portal: new), collectionId: "c1") + "dl/pts/g1")
    }

    func testAnIdenticalKeptEditUnderTheNewNameIsAPlainCopyAndIsDropped() async throws {
        let db = try FieldDatabase()
        let (oldKey, newKey) = keys()
        try await db.upsert(FormRecord(id: oldKey, schemaJson: "same", requiredEngineVersion: nil, cachedAt: "2026-12-25T10:00:00.000Z"))
        try await db.upsert(FormRecord(id: newKey, schemaJson: "same", requiredEngineVersion: nil, cachedAt: "2026-12-25T10:05:00.000Z"))
        try await db.saveQueueRow(queued("q1", "c1", user: "u1", portal: old))
        let moved = try await db.moveWork(userId: "u1", from: old, to: new, collectionId: "c1", nowMs: now)
        XCTAssertTrue(moved)
        let kept = try await db.form(id: newKey)
        XCTAssertEqual(kept?.schemaJson, "same")
        let dropped = try await db.form(id: oldKey)
        XCTAssertNil(dropped, "not offered again at every sign-in")
    }

    func testADifferentKeptEditUnderTheNewNameKeepsBothAndNothingIsDeleted() async throws {
        let db = try FieldDatabase()
        let (oldKey, newKey) = keys()
        try await db.upsert(FormRecord(id: oldKey, schemaJson: "earlier", requiredEngineVersion: nil, cachedAt: "2026-12-25T10:00:00.000Z"))
        try await db.upsert(FormRecord(id: newKey, schemaJson: "later", requiredEngineVersion: nil, cachedAt: "2026-12-25T10:05:00.000Z"))
        try await db.saveQueueRow(queued("q1", "c1", user: "u1", portal: old))
        let moved = try await db.moveWork(userId: "u1", from: old, to: new, collectionId: "c1", nowMs: now)
        XCTAssertTrue(moved)
        let current = try await db.form(id: newKey)
        let earlier = try await db.form(id: oldKey)
        XCTAssertEqual(current?.schemaJson, "later")
        XCTAssertEqual(earlier?.schemaJson, "earlier", "the earlier edit stays where it is")
        let versions = try await db.otherVersions(userId: "u1", from: old, to: new)
        XCTAssertEqual(versions, [FieldDatabase.OtherVersion(oldKey: oldKey, newKey: newKey)])
    }

    func testSwitchingVersionsTradesThemAndTradingAgainTradesBack() async throws {
        let db = try FieldDatabase()
        let (oldKey, newKey) = keys()
        try await db.upsert(FormRecord(id: oldKey, schemaJson: "earlier", requiredEngineVersion: nil, cachedAt: "2026-12-25T10:00:00.000Z"))
        try await db.upsert(FormRecord(id: newKey, schemaJson: "later", requiredEngineVersion: nil, cachedAt: "2026-12-25T10:05:00.000Z"))
        let first = try await db.swapOtherVersions(userId: "u1", from: old, to: new, at: "2026-12-26T00:00:00.000Z")
        XCTAssertEqual(first, 1)
        var current = try await db.form(id: newKey)
        var earlier = try await db.form(id: oldKey)
        XCTAssertEqual(current?.schemaJson, "earlier")
        XCTAssertEqual(earlier?.schemaJson, "later")
        _ = try await db.swapOtherVersions(userId: "u1", from: old, to: new, at: "2026-12-26T00:01:00.000Z")
        current = try await db.form(id: newKey)
        earlier = try await db.form(id: oldKey)
        XCTAssertEqual(current?.schemaJson, "later")
        XCTAssertEqual(earlier?.schemaJson, "earlier")
    }

    func testARecordWhoseEditIsOpenOnAScreenIsNotSwitched() async throws {
        let db = try FieldDatabase()
        let (oldKey, newKey) = keys()
        try await db.upsert(FormRecord(id: oldKey, schemaJson: "earlier", requiredEngineVersion: nil, cachedAt: "2026-12-25T10:00:00.000Z"))
        try await db.upsert(FormRecord(id: newKey, schemaJson: "later", requiredEngineVersion: nil, cachedAt: "2026-12-25T10:05:00.000Z"))
        let swapped = try await db.swapOtherVersions(userId: "u1", from: old, to: new, at: "2026-12-26T00:00:00.000Z", open: [newKey])
        XCTAssertEqual(swapped, 0)
        let current = try await db.form(id: newKey)
        let earlier = try await db.form(id: oldKey)
        XCTAssertEqual(current?.schemaJson, "later")
        XCTAssertEqual(earlier?.schemaJson, "earlier")
    }

    func testAKeyStaysOpenUntilEveryScreenThatOpenedItHasClosed() {
        let key = "editdraft/https://p/api/u1/c1/dl/pts/open-edits-test"
        OpenEdits.markOpen(key)
        OpenEdits.markOpen(key)
        XCTAssertTrue(OpenEdits.keys().contains(key))
        OpenEdits.markClosed(key)
        XCTAssertTrue(OpenEdits.keys().contains(key), "one screen is still open")
        OpenEdits.markClosed(key)
        XCTAssertFalse(OpenEdits.keys().contains(key))
        OpenEdits.markClosed(key)
        XCTAssertFalse(OpenEdits.keys().contains(key), "closing too often changes nothing")
    }

    func testAKeptEditsCounterpartIsTheSameRecordUnderTheCurrentAddress() {
        let scope = AccountScope(userId: "u1", portal: new)
        let (oldKey, newKey) = keys()
        XCTAssertEqual(AddressMove.counterpart(of: oldKey, scope: scope), newKey)
        XCTAssertNil(AddressMove.counterpart(of: newKey, scope: scope), "already under the current address")
        let other = EditDraft.prefix(scope: AccountScope(userId: "u2", portal: old), collectionId: "c1") + "dl/pts/g1"
        XCTAssertNil(AddressMove.counterpart(of: other, scope: scope), "another person's")
    }

    func testAnOfferIsOnlyForThePersonAndAddressItWasMadeFor() {
        let offer = AddressMove.Offer(userId: "u1", from: old, to: new, collectionIds: ["c1"], items: 1, access: [:])
        XCTAssertTrue(AddressMove.isFor(offer, AccountScope(userId: "u1", portal: new)))
        XCTAssertFalse(AddressMove.isFor(offer, AccountScope(userId: "u2", portal: new)), "another person on the same address")
        XCTAssertFalse(AddressMove.isFor(offer, AccountScope(userId: "u1", portal: "https://other/api")), "the same person on another address")
        XCTAssertFalse(AddressMove.isFor(offer, nil), "nobody signed in")
    }

    func testAnAnswerForSomeoneElseWritesNothingIntoThisPersonsCache() async throws {
        let db = try FieldDatabase()
        let offer = AddressMove.Offer(userId: "u1", from: old, to: new, collectionIds: ["c1"], items: 1,
                                      access: ["c1": CollectionFieldAccess(layers: [])])
        await AddressMove.apply(db: db, scope: AccountScope(userId: "u2", portal: new), offer: offer)
        let theirs = try await db.form(id: CollectionFieldAccess.key("c1", scope: AccountScope(userId: "u2", portal: new)))
        XCTAssertNil(theirs)
    }

    func testAClaimOlderThanTwoMinutesOrWithNoReadableTimeIsAbandoned() {
        XCTAssertTrue(QueueClaim.isFresh(lastAttemptAt: stamp(msAgo: 119_000), nowMs: now))
        XCTAssertFalse(QueueClaim.isFresh(lastAttemptAt: stamp(msAgo: 121_000), nowMs: now))
        XCTAssertFalse(QueueClaim.isFresh(lastAttemptAt: nil, nowMs: now))
        XCTAssertFalse(QueueClaim.isFresh(lastAttemptAt: "not a time", nowMs: now))
    }
}
