// SPDX-License-Identifier: AGPL-3.0-or-later
import UIKit
import XCTest
@testable import GratisField

/// An edit left unsaved is kept on the phone, files included, and comes back by itself when the record's edit is opened
/// again, still based on the version of the record it began on. Saving or a confirmed discard clears it.
@MainActor
final class EditDraftTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")
    private var tmp: URL!

    override func setUp() async throws {
        tmp = FileManager.default.temporaryDirectory.appendingPathComponent("editdraft-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
    }

    private func engine() throws -> FieldEngine { try FieldEngine.load(from: Bundle(for: FieldEngine.self)) }

    private let form = #"""
    {"schemaVersion":1,"id":"f1","title":"T","questions":[
      {"id":"name","type":"text","label":"Name"},
      {"id":"pics","type":"photo","label":"Pics"},
      {"id":"visits","type":"group","label":"Visits","repeat":{"min":0},"children":[{"id":"photo","type":"photo","label":"Photo"}]}]}
    """#

    private func world() async throws -> (FieldDatabase, FormCaptureSetup, BlobStore) {
        let db = try FieldDatabase()
        let collection = CollectionRecord(id: "c1", title: "C", mapId: "m", dataJson: "{}", downloadedAt: "t", ownerUserId: scope.userId, portal: scope.portal)
        let layer = LayerRecord(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", label: "Points", geometryType: "Point",
                                fieldsJson: "[]", schemaHash: "h1", editingPolicy: "open", addable: true, boundFormItemId: "f1")
        try await db.upsert(collection)
        try await db.upsert(layer)
        try await db.upsert(FormRecord(id: "f1", schemaJson: form, requiredEngineVersion: nil, cachedAt: "t"))
        var setup = FormCaptureSetup(collection: collection, layer: layer, scope: scope, featureId: "feat1", geometry: nil, fix: nil)
        setup.editing = FormEditContext(original: ["name": .string("A")], baseObservationId: "obs1")
        return (db, setup, BlobStore(supportDir: tmp, db: db))
    }

    private func png() throws -> Data {
        try XCTUnwrap(UIGraphicsImageRenderer(size: CGSize(width: 40, height: 40)).image { c in
            UIColor.blue.setFill(); c.fill(CGRect(x: 0, y: 0, width: 40, height: 40)) }.pngData())
    }

    private func key(_ scope: AccountScope) -> String {
        EditDraft.key(scope: scope, collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "feat1")
    }

    func testAnEditLeftUnsavedComesBackOnTheVersionItBeganOn() async throws {
        let (db, setup, store) = try await world()
        let first = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        XCTAssertNil(first.message, "nothing was left before")
        first.controller.answer("name", .string("B"))
        await first.leave()
        let stored = try await db.form(id: key(scope))
        let kept = try XCTUnwrap(EditDraft.decode(stored?.schemaJson))
        XCTAssertEqual(kept.answers["name"], .string("B"))
        XCTAssertEqual(kept.original["name"], .string("A"))
        XCTAssertEqual(kept.base, "obs1")

        // The record changed on the portal meanwhile: the screen is opened on the newer version.
        var newer = setup
        newer.editing = FormEditContext(original: ["name": .string("C")], baseObservationId: "obs2")
        let second = try await FormCaptureModel.prepare(newer, db: db, engine: try engine(), blobs: store)
        XCTAssertEqual(second.message, String(localized: "edit_resumed"))
        XCTAssertEqual(second.controller.snapshot.response["name"], .string("B"), "the person's answer is back")
        XCTAssertEqual(second.setup.editing?.baseObservationId, "obs1", "still based on the version it began on")
        XCTAssertEqual(second.setup.editing?.original["name"], .string("A"))
    }

    func testAnEditThatWasNotTouchedKeepsNothing() async throws {
        let (db, setup, store) = try await world()
        let first = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        await first.leave()
        let stored = try await db.form(id: key(scope))
        XCTAssertNil(stored)
    }

    func testAnotherPersonOnTheSamePhoneSeesNothingOfIt() async throws {
        let (db, setup, store) = try await world()
        let first = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        first.controller.answer("name", .string("B"))
        await first.leave()
        var other = setup
        other.scope = AccountScope(userId: "u2", portal: scope.portal)
        let second = try await FormCaptureModel.prepare(other, db: db, engine: try engine(), blobs: store)
        XCTAssertNil(second.message)
        XCTAssertEqual(second.controller.snapshot.response["name"], .string("A"), "the record as it is")
        let theirs = try await db.form(id: key(other.scope))
        XCTAssertNil(theirs)
    }

    func testNewFilesAtTheTopLevelAndInAnEntryAreKeptAndBothGoWhenTheEditIsSaved() async throws {
        let (db, setup, store) = try await world()
        let first = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        let support = try XCTUnwrap(first.photos)
        let top = try await support.add(questionKey: "pics", image: try png())
        first.controller.setBlobs("pics", ids: [top.record.id], facts: [top.record.id: top.facts])
        first.controller.answer("visits", .array([.object([:])]))
        let inEntry = try await support.add(questionKey: "visits[0].photo", image: try png())
        first.controller.setBlobs("visits[0].photo", ids: [inEntry.record.id], facts: [inEntry.record.id: inEntry.facts])
        await first.leave()

        for id in [top.record.id, inEntry.record.id] {
            let row = try await db.blob(id: id)
            XCTAssertEqual(row?.state, BlobStates.held, "the file stays on the phone with the edit")
        }
        // A launch sweep far in the future still leaves them: a kept edit names them.
        let far = ISO8601DateFormatter().string(from: Date().addingTimeInterval(30 * 24 * 3600))
        let swept = try await db.orphanedFormBlobIds(before: far)
        XCTAssertFalse(swept.contains(top.record.id) || swept.contains(inEntry.record.id))

        let second = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        XCTAssertEqual(second.message, String(localized: "edit_resumed"))
        XCTAssertTrue(second.controller.snapshot.response["pics"]?.jsonString.contains(top.record.id) == true)
        XCTAssertTrue(second.controller.snapshot.response["visits"]?.jsonString.contains(inEntry.record.id) == true)
        let stillThere = try await db.blob(id: top.record.id)
        XCTAssertNotNil(stillThere, "opening it again does not clear its files")

        let saved = await second.submit()
        XCTAssertTrue(saved, "saved on the version it began on")
        let queued = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(queued.count, 1)
        XCTAssertEqual(queued.first?.baseObservationId, "obs1")
        for id in [top.record.id, inEntry.record.id] {
            let row = try await db.blob(id: id)
            XCTAssertNotNil(row, "both files are still there for the drain")
            XCTAssertNotEqual(row?.state, BlobStates.held, "and released to be sent with the edit")
        }
        let gone = try await db.form(id: key(scope))
        XCTAssertNil(gone, "saved: nothing is kept")
    }

    func testAConfirmedDiscardRemovesTheEditAndItsFiles() async throws {
        let (db, setup, store) = try await world()
        let first = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        let support = try XCTUnwrap(first.photos)
        let top = try await support.add(questionKey: "pics", image: try png())
        first.controller.setBlobs("pics", ids: [top.record.id], facts: [top.record.id: top.facts])
        await first.leave()
        let kept = try await db.form(id: key(scope))
        XCTAssertNotNil(kept)

        let second = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        second.discardEdit()
        await second.leave()
        let gone = try await db.form(id: key(scope))
        XCTAssertNil(gone)
        let file = try await db.blob(id: top.record.id)
        XCTAssertNil(file, "its files go with it")
        let third = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        XCTAssertNil(third.message)
    }

    func testAKeptEditThatCannotBeReadIsLeftAloneWithItsFiles() async throws {
        let (db, setup, store) = try await world()
        let first = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        let support = try XCTUnwrap(first.photos)
        let top = try await support.add(questionKey: "pics", image: try png())
        first.controller.setBlobs("pics", ids: [top.record.id], facts: [top.record.id: top.facts])
        await first.leave()
        // The row is damaged but still names the file.
        let broken = "not an edit, but it names \(top.record.id)"
        try await db.upsert(FormRecord(id: key(scope), schemaJson: broken, requiredEngineVersion: nil, cachedAt: "t"))

        let second = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        XCTAssertTrue(second.draftUnreadable)
        XCTAssertEqual(second.message, String(localized: "edit_draft_unreadable"))
        second.controller.answer("name", .string("typed over it"))
        await second.leave()
        let row = try await db.form(id: key(scope))
        XCTAssertEqual(row?.schemaJson, broken, "never overwritten or removed")
        let file = try await db.blob(id: top.record.id)
        XCTAssertNotNil(file, "its files are kept")
        XCTAssertEqual(file?.state, BlobStates.held)
        let far = ISO8601DateFormatter().string(from: Date().addingTimeInterval(30 * 24 * 3600))
        let swept = try await db.orphanedFormBlobIds(before: far)
        XCTAssertFalse(swept.contains(top.record.id))
    }

    func testAFormThatChangedSinceIsSaidWhenTheEditComesBack() async throws {
        let (db, setup, store) = try await world()
        let first = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        first.controller.answer("name", .string("B"))
        await first.leave()
        var changed = setup
        changed.layer.schemaHash = "h2"
        let second = try await FormCaptureModel.prepare(changed, db: db, engine: try engine(), blobs: store)
        XCTAssertEqual(second.message, String(localized: "edit_resumed_changed_form"))
    }

    func testTheSaveAndTheRemovalOfTheKeptEditAreOneWrite() async throws {
        let (db, setup, store) = try await world()
        let first = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        first.controller.answer("name", .string("B"))
        await first.leave()
        let kept = try await db.form(id: key(scope))
        XCTAssertNotNil(kept)
        let edit = FeatureEdit(collectionId: "c1", op: "update", dataLayerId: "dl", layerKey: "pts", globalId: "feat1",
                               geometry: nil, properties: .object(["name": .string("B")]), schemaHash: "h1", scope: scope,
                               baseObservationId: "obs1", clearingForm: key(scope))
        _ = try await FeatureQueue(db: db, engine: FieldEngineFold(engine: try engine())).enqueue(edit)
        let queued = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(queued.count, 1)
        let gone = try await db.form(id: key(scope))
        XCTAssertNil(gone, "queued and cleared together")
    }

    func testUnfinishedEditsAreCountedAndGoWithTheCollectionWhenRemoved() async throws {
        let (db, setup, store) = try await world()
        let first = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        first.controller.answer("name", .string("B"))
        await first.leave()
        let signOutCount = await db.editDraftCount(prefix: EditDraft.prefix(scope: scope))
        XCTAssertEqual(signOutCount, 1)
        let other = await db.editDraftCount(prefix: EditDraft.prefix(scope: AccountScope(userId: "u2", portal: scope.portal)))
        XCTAssertEqual(other, 0)
        let removal = CollectionRemoval(db: db, blobs: store, supportDir: tmp)
        let preview = await removal.preview(scope: scope, collectionId: "c1")
        XCTAssertEqual(preview.drafts, 1)
        XCTAssertTrue(preview.losesWork)
        let removed = try await removal.remove(scope: scope, collectionId: "c1")
        XCTAssertTrue(removed)
        let left = await db.editDraftCount(prefix: EditDraft.prefix(scope: scope))
        XCTAssertEqual(left, 0)
    }

    private func saveBesideABrokenRow(_ broken: (String) -> String) async throws {
        let (db, setup, store) = try await world()
        let first = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        let support = try XCTUnwrap(first.photos)
        let old = try await support.add(questionKey: "pics", image: try png())
        first.controller.setBlobs("pics", ids: [old.record.id], facts: [old.record.id: old.facts])
        await first.leave()
        let text = broken(old.record.id)
        try await db.upsert(FormRecord(id: key(scope), schemaJson: text, requiredEngineVersion: nil, cachedAt: "t"))

        // The clean-up sweep leaves the record's held files alone whatever the row says.
        let far = ISO8601DateFormatter().string(from: Date().addingTimeInterval(30 * 24 * 3600))
        let swept = try await db.orphanedFormBlobIds(before: far)
        XCTAssertFalse(swept.contains(old.record.id), "a row the sweep cannot read keeps the record's files")

        let second = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        let fresh = try await XCTUnwrap(second.photos).add(questionKey: "pics", image: try png())
        second.controller.setBlobs("pics", ids: [fresh.record.id], facts: [fresh.record.id: fresh.facts])
        second.controller.answer("name", .string("B"))
        let saved = await second.submit()
        XCTAssertTrue(saved)
        let oldRow = try await db.blob(id: old.record.id)
        XCTAssertEqual(oldRow?.state, BlobStates.held, "not this edit's file: not sent")
        let freshRow = try await db.blob(id: fresh.record.id)
        XCTAssertNotEqual(freshRow?.state, BlobStates.held, "the file taken in this edit goes with it")
        let row = try await db.form(id: key(scope))
        XCTAssertEqual(row?.schemaJson, text)
    }

    func testASaveLeavesTheFilesOfAnUnreadableKeptEditHeld() async throws {
        try await saveBesideABrokenRow { "not an edit, but it names \($0)" }
    }

    func testASaveBesideAnEmptyRowLeavesItsFilesHeld() async throws {
        try await saveBesideABrokenRow { _ in "" }
    }

    func testASaveBesideARowCutOffInsideAFileIdLeavesItsFilesHeld() async throws {
        try await saveBesideABrokenRow { #"{"answers":{"pics":["# + String($0.dropLast(8)) }
    }

    func testAConfirmedDiscardRemovesAnUnreadableKeptEditAndItsFiles() async throws {
        let (db, setup, store) = try await world()
        let first = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        let support = try XCTUnwrap(first.photos)
        let old = try await support.add(questionKey: "pics", image: try png())
        first.controller.setBlobs("pics", ids: [old.record.id], facts: [old.record.id: old.facts])
        await first.leave()
        try await db.upsert(FormRecord(id: key(scope), schemaJson: "garbage \(old.record.id)", requiredEngineVersion: nil, cachedAt: "t"))

        let second = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        XCTAssertTrue(second.controller.touched, "Back asks before leaving")
        await second.leave()
        let stillThere = try await db.form(id: key(scope))
        XCTAssertNotNil(stillThere, "leaving without confirming removes nothing")

        let third = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        third.discardEdit()
        await third.leave()
        let gone = try await db.form(id: key(scope))
        XCTAssertNil(gone)
        let file = try await db.blob(id: old.record.id)
        XCTAssertNil(file)
    }

    func testDiscardingAWriteLeavesTheHeldFilesOfAnUnfinishedEditAndItGetsSent() async throws {
        let (db, setup, store) = try await world()
        let first = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        let support = try XCTUnwrap(first.photos)
        let photo = try await support.add(questionKey: "pics", image: try png())
        first.controller.setBlobs("pics", ids: [photo.record.id], facts: [photo.record.id: photo.facts])
        await first.leave()

        // The Outbox throws away a refused update of the record: held files belong to the edit, not to that write.
        await store.deleteAll(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "feat1", keepingEntryFiles: true, keepingHeld: true)
        let still = try await db.blob(id: photo.record.id)
        XCTAssertEqual(still?.state, BlobStates.held)
        let keptRow = try await db.form(id: key(scope))
        XCTAssertNotNil(keptRow)

        let second = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        XCTAssertEqual(second.message, String(localized: "edit_resumed"))
        let saved = await second.submit()
        XCTAssertTrue(saved)
        let sent = try await db.blob(id: photo.record.id)
        XCTAssertNotNil(sent)
        XCTAssertNotEqual(sent?.state, BlobStates.held, "released to be sent with the edit")
    }

    func testDeletingTheRecordTakesTheKeptEditAndItsFilesWithIt() async throws {
        let (db, setup, store) = try await world()
        let first = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        let support = try XCTUnwrap(first.photos)
        let photo = try await support.add(questionKey: "pics", image: try png())
        first.controller.setBlobs("pics", ids: [photo.record.id], facts: [photo.record.id: photo.facts])
        await first.leave()
        await store.deleteAll(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "feat1", forgettingEditOf: scope)
        let file = try await db.blob(id: photo.record.id)
        XCTAssertNil(file)
        let row = try await db.form(id: key(scope))
        XCTAssertNil(row)
        let n = await db.editDraftCount(prefix: EditDraft.prefix(scope: scope))
        XCTAssertEqual(n, 0)
    }

    /// The collection page counts and lists drafts of new records. A kept edit is a different thing and is not one.
    func testAKeptEditIsNotCountedOrListedAsADraft() async throws {
        let (db, setup, store) = try await world()
        let first = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        first.controller.answer("name", .string("B"))
        await first.leave()
        let row = try await db.form(id: key(scope))
        XCTAssertNotNil(row, "the edit is kept")
        let listed = try await db.drafts(collectionId: "c1")
        XCTAssertTrue(listed.isEmpty, "not in the Drafts list")
        let all = try await db.allDrafts()
        XCTAssertTrue(AppModel.draftCounts(all, scope: scope).isEmpty, "not in the Drafts tile or the card chip")
    }

    /// Voice "done" said twice calls submit twice. The second one sends nothing: one edit is queued, once.
    func testASecondSubmitWhileTheFirstRunsQueuesNothingMoreForAnEdit() async throws {
        let (db, setup, store) = try await world()
        let model = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        model.controller.answer("name", .string("Said twice"))
        async let first = model.submit()
        async let second = model.submit()
        let results = await [first, second]
        XCTAssertEqual(results.filter { $0 }.count, 1, "only one of the two submits sends")
        let queued = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(queued.count, 1)
    }

    /// A new record is where a second copy would hurt most: one insert, once.
    func testASecondSubmitWhileTheFirstRunsQueuesNothingMoreForANewRecord() async throws {
        let (db, edit, store) = try await world()
        let setup = FormCaptureSetup(collection: edit.collection, layer: edit.layer, scope: scope, featureId: "new1",
                                     geometry: Geometries.geoJSON(.point, [LatLon(lat: 33.5, lon: -117.2)]), fix: nil)
        let model = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        model.controller.answer("name", .string("Said twice"))
        async let first = model.submit()
        async let second = model.submit()
        let results = await [first, second]
        XCTAssertEqual(results.filter { $0 }.count, 1, "only one of the two submits sends")
        let queued = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(queued.filter { $0.op == "insert" }.count, 1)
    }
}
