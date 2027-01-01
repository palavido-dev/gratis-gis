// SPDX-License-Identifier: AGPL-3.0-or-later
import Combine
import Foundation

/// What a form capture needs to know about where and on what a record is being made.
struct FormCaptureSetup {
    var collection: CollectionRecord
    var layer: LayerRecord
    var scope: AccountScope
    /// The feature's id: the draft's id and, once submitted, the queued insert's `globalId`.
    var featureId: String
    var geometry: JSONValue?
    var fix: GpsFix?
    /// Set when an existing feature is being edited, not a new one made.
    var editing: FormEditContext?
    /// Set when the record is a related record of a feature: the parent it is for.
    var relatedTo: RelatedParent?
    /// A class tapped in the Collect list: the styling field's value the new record starts with.
    var classPreset: ClassPreset?
}

/// The feature a related record is for. The key column is never a form field: it is written into the record when it
/// is queued, and kept in the draft so a resumed draft still knows its parent.
struct RelatedParent: Equatable {
    var fkColumn: String
    var parentId: String
    /// The parent's name, for the banner on the form ("For SW-03 Outfall").
    var title: String
    /// `dataLayerId/layerKey` of the parent, to come back to it after the form.
    var parentLayerId: String

    static let key = "_related"

    var json: JSONValue {
        .object(["fk": .string(fkColumn), "parent": .string(parentId), "title": .string(title), "layer": .string(parentLayerId)])
    }

    static func from(_ v: JSONValue?) -> RelatedParent? {
        guard let fk = v?["fk"]?.stringValue, let id = v?["parent"]?.stringValue else { return nil }
        return RelatedParent(fkColumn: fk, parentId: id, title: v?["title"]?.stringValue ?? "", parentLayerId: v?["layer"]?.stringValue ?? "")
    }
}

/// What an edit of an existing feature starts from.
struct FormEditContext {
    /// The record's answers as the form opens (service columns left out), the base for the diff.
    var original: JSONObject
    /// `_observation_id` of the record as read, so the portal can tell when somebody else changed it first. Nil for a
    /// feature still in the outbox.
    var baseObservationId: String?
}

/// A placed feature's form: which form (the layer's bound one, else the one the engine derives from the layer's
/// fields), the draft kept as the person fills it in, and the submit that stamps the record and queues the insert.
/// Mirrors Android's `FormCaptureViewModel` for the parts that need no files (photos, signatures, audio and
/// files arrive with I10). Every rule (visibility, validation, calculations, the GPS stamp) is the engine's.
@MainActor
final class FormCaptureModel: ObservableObject, Identifiable {
    let controller: FormController
    /// One form per feature id.
    let id: String
    @Published private(set) var driftWarning = false
    @Published private(set) var message: String?
    @Published private(set) var saving = false
    /// True once the record is in the queue.
    @Published private(set) var submitted = false
    /// Leaving was asked for and the draft could not be written: the screen stays and asks what to do.
    @Published private(set) var leaveFailed = false
    private var leaveInFlight = false
    /// The last write left a draft on the phone (false when the form was empty and the draft was removed).
    private(set) var draftKept = false
    /// The draft write is taking a while: say so, without closing.
    @Published private(set) var stillSaving = false
    /// Told when a new record has been queued, so the app can offer Undo for a few seconds.
    var onInserted: ((QueueRecord, [String]) -> Void)?
    /// The write that followed `onInserted` failed: the record is not queued.
    var onInsertFailed: ((QueueRecord) -> Void)?

    /// Where this form's photos are made and kept.
    private(set) var photos: PhotoSupport?
    /// Files a queued record already holds for its questions when its edit opens. They are part of the record as it was, so
    /// they are never counted as new files or as a change.
    fileprivate(set) var sentFileIds: Set<String> = []
    /// The record's own photos, when its layer takes attachments (or a resumed draft already holds some).
    private(set) var attachments: LayerAttachments?
    /// Where an edit's new photos are made and kept: the record's own photos and the form's photo questions (new ones
    /// are added to what the portal holds; signature, audio and file questions stay as they were).
    private var attachmentSupport: PhotoSupport?
    private(set) var setup: FormCaptureSetup
    /// Where a save asks which pick list each rule reads; nil with no portal (tests, signed out), when the saved copies serve.
    var ruleLists: RuleListAPI?
    private let db: FieldDatabase
    private let engine: FieldEngine
    /// Asks the portal for a pick list the phone does not hold; nil with no portal.
    private var fetchPickList: ((String) async -> PickListRefs.Fetched?)?
    private let gps: GpsRuling
    private let userRequiredM: () -> Double?
    private var capturedHash: String?
    private var sub: AnyCancellable?
    private var closed = false
    /// Whether this form is still the one on screen (a recording that ends later asks).
    var isOpen: Bool { !closed && !closing }
    /// The form has finished: its last write is done.
    var isClosed: Bool { closed }
    /// The form is between its last wait and its last write (a clip that ends now waits for it to finish).
    var isClosing: Bool { closing && !closed }

    /// Wait for any clip still being saved, telling the person ("Saving..."), for at most ten seconds.
    private func waitForClips() async {
        let key = openKey
        guard OpenRecords.shared.pendingClips(key) > 0 else { return }
        let note = String(localized: "photo_saving")
        message = note
        await OpenRecords.shared.awaitClips(key)
        if message == note { message = nil }
    }
    /// Set once the form has waited for its clips and is about to take its last snapshot: a clip that ends after this takes the late path.
    private var closing = false

    /// The key this form's record is found under while it is open (see `OpenRecords`).
    var openKey: String {
        OpenRecords.key(collectionId: setup.collection.id, dataLayerId: setup.layer.dataLayerId, layerKey: setup.layer.layerKey, globalId: setup.featureId)
    }

    /// The same, for a form that is still loading: it is waited for (a few seconds at most).
    func takeLateClipWhenReady(path: String, blobId: String, facts: BlobFacts?, entryKeys: [String: String] = [:],
                               lineage: String? = nil) async -> LateTake {
        var waited = 0
        while isOpen, !controller.ready, waited < 200 { try? await Task.sleep(nanoseconds: 50_000_000); waited += 1 }
        if isOpen, !controller.ready { return .notReady }
        switch offerLateClip(path: path, blobId: blobId, facts: facts, entryKeys: entryKeys, lineage: lineage) {
        case .taken: return .taken
        // The entry cannot be told apart from another one: nothing is decided, the file stays.
        case .unproven: return isOpen ? .notReady : .closed
        case .refused: return isOpen ? .refused : .closed
        }
    }

    /// What became of a clip offered to a reopened form.
    enum LateTake: Equatable {
        case taken
        /// The form is open and ready, and the clip does not belong in it (the entry is another one now).
        case refused
        /// The form never finished loading in the time given, or the entry cannot be proven: nothing is decided.
        case notReady
        /// The form closed (or began to) while the clip waited: look again.
        case closed
    }

    private enum Offer { case taken, refused, unproven }

    /// A recording of this record that finished while the form was reopened: it goes into the open form, never the stored
    /// draft behind it, where this form's next save would overwrite it. False when the form is closed or the entry the
    /// clip was recorded for is no longer the same one.
    func takeLateClip(path: String, blobId: String, facts: BlobFacts?, entryKeys: [String: String] = [:],
                      lineage: String? = nil) -> Bool {
        offerLateClip(path: path, blobId: blobId, facts: facts, entryKeys: entryKeys, lineage: lineage) == .taken
    }

    private func offerLateClip(path: String, blobId: String, facts: BlobFacts?, entryKeys: [String: String],
                               lineage: String?) -> Offer {
        guard isOpen, controller.ready else { return .refused }
        let snap = controller.snapshot
        // The open form knows its entries' ids, so the entry is found wherever it is now.
        switch LateClips.placeInOpen(snap, path: path, entryKeys: entryKeys, lineage: lineage, blobId: blobId) {
        case .gone: return .refused
        case .unproven: return .unproven
        case .put(let placed):
            // The question's path where the entry is NOW: the same as `path` unless an entry before it was removed.
            var target = path
            // Only ids of the recording's own family move the question: another family's leave it where it was.
            if let lineage, lineage == snap.entryLineage, case .at(let now) = LateClips.resolve(snap.response, storedIds: snap.entryIds, path: path, entryKeys: entryKeys) { target = now }
            let ids = AnswerCodec.toBlobIds(ResponsePath.get(placed, target))
            controller.setBlobs(target, ids: ids.contains(blobId) ? ids : ids + [blobId], facts: facts.map { [blobId: $0] } ?? [:])
            return .taken
        }
    }
    /// Set when the form's location question places the record (see `FormPlacement`); its answer is the geometry.
    private(set) var locationQuestionId: String?
    /// The receiver fix last handed to the form's Location question by "Use my location".
    private var receiverFix: GpsFix?
    fileprivate var lastLocationAnswer: JSONValue?
    private var locationSub: AnyCancellable?
    /// Set while "Use my location" waits on a fix looser than the requirement: wait, or capture anyway (flagged).
    @Published private(set) var accuracyWarning: AccuracyWarning?
    private var persistTask: Task<Void, Never>?
    /// The person confirmed throwing the edit away: leaving then removes what it kept, files included.
    private var editDiscarded = false
    /// A kept edit is there but could not be read: it, its row and its files are never changed or removed.
    private(set) var draftUnreadable = false
    /// The form's version when the kept edit began.
    private(set) var draftHash: String?
    /// A placed record whose parent its location does not decide: the sheet asks which one.
    @Published private(set) var parentAsk: ParentAsk?
    private var parentAnswer: CheckedContinuation<ParentCandidate?, Never>?
    /// The record a warning was last shown for: saving the same one again goes through.
    private var warnedRecord: String?

    private init(controller: FormController, setup: FormCaptureSetup, db: FieldDatabase, engine: FieldEngine, gps: GpsRuling,
                 userRequiredM: @escaping () -> Double?, capturedHash: String?) {
        self.controller = controller
        self.id = setup.featureId
        self.setup = setup
        self.db = db
        self.engine = engine
        self.gps = gps
        self.userRequiredM = userRequiredM
        self.capturedHash = capturedHash
    }

    /// The kept edit this screen told `OpenEdits` it has open, so it is told again when the screen goes.
    private var openEditKey: String?

    deinit {
        if let openEditKey { OpenEdits.markClosed(openEditKey) }
    }

    /// Build the form for `setup` and open it, with the draft's answers when `draft` is the account's own.
    static func prepare(_ setup: FormCaptureSetup, db: FieldDatabase, engine: FieldEngine, draft: DraftRecord? = nil,
                        userRequiredM: @escaping () -> Double? = { nil }, blobs: BlobStore? = nil,
                        fetchPickList: ((String) async -> PickListRefs.Fetched?)? = nil,
                        existingAttachments: (() async -> ExistingAttachments?)? = nil,
                        deleteExisting: ((ExistingAttachment) async throws -> Void)? = nil, scannedCode: String? = nil,
                        classPreset: ClassPreset? = nil) async throws -> FormCaptureModel {
        var setup = setup
        // An edit left unsaved comes back by itself, on the version of the record it began on (the form then judges
        // the person's changes against that version, so a record changed meanwhile is caught when it is saved).
        var resumed: EditDraft?
        var unreadable = false
        if setup.editing != nil, draft == nil {
            let key = EditDraft.key(scope: setup.scope, collectionId: setup.collection.id, dataLayerId: setup.layer.dataLayerId, layerKey: setup.layer.layerKey, globalId: setup.featureId)
            switch await EditDraft.read(db: db, key: key) {
            case .none: break
            case .unreadable: unreadable = true
            case .readable(let kept):
                resumed = kept
                setup.editing = FormEditContext(original: kept.original, baseObservationId: kept.base)
            }
        }
        // The class tapped in the Collect list rides in the setup, so the early draft below keeps it too.
        if setup.editing == nil, setup.classPreset == nil { setup.classPreset = classPreset }
        // The placed shape is kept before anything that can fail (a form not on the device, an engine error, the
        // engine-version gate), so a walked line is never lost to a form that would not open.
        if draft == nil, setup.editing == nil { await checkpoint(setup, schemaHash: setup.layer.schemaHash, db: db) }
        let (rawSchema, requiredVersion) = try await schema(for: setup.layer, db: db, engine: engine)
        var schema = try await resolvePickLists(rawSchema, db: db, scope: setup.scope, fetch: fetchPickList)
        // A record on a point layer opened from the start screen has no map to be placed on: the form's own location
        // question places it (one is added when the form has none), and its answer becomes the geometry.
        // A related record is for its parent and takes no place of its own (a resumed one says so in its draft).
        var isRelated = setup.relatedTo != nil
        if let d = draft, setup.scope.ownsDraft(d), case .object(let o)? = JSONValue.parse(d.responseJson), RelatedParent.from(o[RelatedParent.key]) != nil { isRelated = true }
        let placedByForm = setup.editing == nil && setup.geometry == nil && !isRelated && FormPlacement.isPointLayer(setup.layer.geometryType)
        if placedByForm { schema = FormPlacement.withLocationQuestion(schema, label: String(localized: "form_location_question")) }
        let session = FormSession(schema: schema, engine: FieldEngineFormEngine(engine: engine), keepGeometryQuestion: placedByForm)
        let own = draft.flatMap { setup.scope.ownsDraft($0) ? $0 : nil }
        var saved: JSONObject = [:]
        if let own, case .object(let o)? = JSONValue.parse(own.responseJson) { saved = o }
        // The hash the draft was started against rides in its saved answers; a draft from before it was kept
        // cannot be compared and is not warned about.
        let hash = own == nil ? setup.layer.schemaHash : SchemaDrift.capturedHash(saved)
        if setup.relatedTo == nil, own != nil { setup.relatedTo = RelatedParent.from(saved[RelatedParent.key]) }
        saved.removeValue(forKey: RelatedParent.key)
        // The class tapped in the Collect list: a resumed draft brings its own.
        var preset = setup.classPreset
        if own != nil, let kept = ClassPreset.from(saved[ClassPreset.key]) { preset = kept }
        saved.removeValue(forKey: ClassPreset.key)
        // The ids of the entries the draft held ride beside its answers, never in them.
        let savedEntryIds = own != nil ? EntryIds.read(saved) : [:]
        let savedLineage = own != nil ? EntryIds.readLineage(saved) : nil
        saved.removeValue(forKey: EntryIds.key)
        saved.removeValue(forKey: EntryIds.lineageKey)
        setup.classPreset = setup.editing == nil ? preset : nil
        // It starts the styling field as an ordinary answer, editable when the question is. A question hidden now may
        // show later, so it is seeded wherever the form has it; a field the form lacks is filled when the record is saved.
        if own == nil, setup.editing == nil, let preset, session.model.find(preset.field) != nil, saved[preset.field] == nil || saved[preset.field] == .null {
            saved[preset.field] = preset.typed(fieldType: Self.presetType(session.model.find(preset.field)))
        }
        // A code scanned to find an asset that was not there: a new record's first empty barcode question starts with it.
        if own == nil, setup.editing == nil, let scannedCode, !scannedCode.isEmpty,
           let id = AssetLookup.barcodeQuestionIds(schema).first(where: { saved[$0] == nil || saved[$0] == .null || saved[$0] == .string("") }) {
            saved[id] = .string(scannedCode)
        }
        let controller = FormController(session: session)
        let model = FormCaptureModel(controller: controller, setup: setup, db: db, engine: engine, gps: FieldEngineGps(engine: engine),
                                     userRequiredM: userRequiredM, capturedHash: hash)
        model.fetchPickList = fetchPickList
        // While this screen is open it owns the key: swapping the versions behind it would let its next save overwrite one.
        if setup.editing != nil, !unreadable {
            model.openEditKey = model.editDraftKey
            OpenEdits.markOpen(model.editDraftKey)
            // The id of this edit: the stored row's, else a new one. A stored row from before ids were kept becomes this screen's own now.
            if let id = resumed?.editId { model.editId = id }
            else if resumed != nil { try? await db.claimEditDraft(key: model.editDraftKey, mine: model.editId) }
        }
        if placedByForm {
            model.locationQuestionId = FormPlacement.questionId(schema)
            model.lastLocationAnswer = saved[FormPlacement.questionId(schema) ?? ""]
        }
        // Files a queued record still holds on this phone (not in its answers until it is sent) show in its edit form.
        var openAnswers = resumed?.answers ?? setup.editing?.original
        if blobs != nil, setup.editing != nil, !session.blobIds.isEmpty || !session.entryBlobQuestionIds.isEmpty {
            let held = await HeldFiles.load(db: db, scope: setup.scope, collectionId: setup.collection.id, dataLayerId: setup.layer.dataLayerId,
                                            layerKey: setup.layer.layerKey, globalId: setup.featureId, includeHeld: false)
            if !held.isEmpty {
                if resumed == nil { openAnswers = held.merged(into: setup.editing?.original ?? [:]) }
                model.sentFileIds = held.allIds
                for (id, name) in held.names {
                    if let row = try? await db.blob(id: id) { session.blobFacts[id] = BlobFacts(fileName: name, mimeType: row.mimeType, sizeBytes: row.sizeBytes) }
                }
            }
        }
        // The files a waiting write of this record names in an entry's answer (a placeholder) are shown again and are not new.
        if setup.editing != nil {
            for id in PendingFiles.all(.object(setup.editing?.original ?? [:])) {
                model.sentFileIds.insert(id)
                if let row = try? await db.blob(id: id) { session.blobFacts[id] = BlobFacts(fileName: row.fileName, mimeType: row.mimeType, sizeBytes: row.sizeBytes) }
            }
        }
        let hasFileQuestions = !session.blobIds.isEmpty || !session.entryBlobQuestionIds.isEmpty
        if let blobs, setup.editing != nil, setup.layer.attachmentsEnabled || hasFileQuestions {
            // An edit may add photos to the record itself and to its photo questions. Any held from an edit that was
            // never saved are not this one's.
            let support = PhotoSupport(store: blobs, db: db, scope: setup.scope, collectionId: setup.collection.id,
                                       dataLayerId: setup.layer.dataLayerId, layerKey: setup.layer.layerKey, featureId: setup.featureId)
            // A kept edit's files stay with it; any held from an edit nobody kept are not this one's.
            // A kept edit that could not be read keeps its files too.
            if resumed == nil, !unreadable { await support.deleteHeld() }
            model.attachmentSupport = support
            if hasFileQuestions { model.photos = support }
            // An entry removed from the form takes the files held for it in this edit with it.
            controller.onFilesDropped = { ids in Task { for id in ids { await support.remove(id) } } }
        }
        if let support = model.attachmentSupport, setup.editing != nil, setup.layer.attachmentsEnabled {
            // A form with its own photo question takes new photos there; this section then only lists and deletes.
            let section = LayerAttachments(photos: support, ids: [], canAdd: session.photoIds.isEmpty)
            model.attachments = section
            if let existingAttachments {
                section.deleteExisting = { [weak section] item in
                    // It leaves the list at once; a failure to queue it puts it back.
                    section?.message = nil
                    section?.existingItems.removeAll { $0.id == item.id }
                    if let n = section?.existing { section?.existing = max(0, n - 1) }
                    do {
                        try await deleteExisting?(item)
                    } catch {
                        section?.existingItems.append(item)
                        if let n = section?.existing { section?.existing = n + 1 }
                        section?.message = error.localizedDescription
                    }
                }
                Task { @MainActor in
                    guard let found = await existingAttachments() else { return }
                    section.existing = found.count
                    section.existingItems = found.items
                }
            }
        }
        if let blobs, setup.editing == nil {
            let support = PhotoSupport(store: blobs, db: db, scope: setup.scope, collectionId: setup.collection.id,
                                       dataLayerId: setup.layer.dataLayerId, layerKey: setup.layer.layerKey, featureId: setup.featureId)
            model.photos = support
            // An entry removed from the form takes its files with it.
            controller.onFilesDropped = { ids in Task { for id in ids { await support.remove(id) } } }
            // Photos a resumed draft already holds for the record itself (no question key).
            let held = ((try? await db.blobs(collectionId: setup.collection.id, dataLayerId: setup.layer.dataLayerId,
                                             layerKey: setup.layer.layerKey, globalId: setup.featureId)) ?? [])
                .filter { $0.fieldKey == nil && setup.scope.ownsBlob($0) }.map(\.id)
            if setup.layer.attachmentsEnabled || !held.isEmpty {
                model.attachments = LayerAttachments(photos: support, ids: held, canAdd: setup.layer.attachmentsEnabled && session.photoIds.isEmpty)
            }
            // The engine checks a file's size and type from what the device knows, so a resumed draft's files are read in.
            for slot in session.blobSlots(saved) {
                let ids = AnswerCodec.toBlobIds(ResponsePath.get(saved, slot.path))
                if !ids.isEmpty { for (k, v) in await support.facts(ids) { session.blobFacts[k] = v } }
            }
        }
        model.driftWarning = own != nil && SchemaDrift.drifted(captured: hash, current: setup.layer.schemaHash)
        // What the record holds: a path or area left as it is is not checked again.
        session.stored = setup.editing?.original
        await controller.open(openAnswers ?? SchemaDrift.strip(saved), entryIds: resumed?.entryIds ?? savedEntryIds,
                              lineage: resumed != nil ? resumed?.entryLineage : savedLineage, requiredEngineVersion: requiredVersion)
        if setup.editing == nil {
            if controller.ready, own == nil, setup.geometry != nil { await model.persist() }
            model.watch()
        } else {
            model.draftUnreadable = unreadable
            if unreadable {
                // Back asks before leaving, and only a confirmed discard removes the kept edit and its files.
                controller.markTouched()
            }
            model.draftHash = resumed?.schemaHash ?? setup.layer.schemaHash
            if unreadable { model.message = String(localized: "edit_draft_unreadable") }
            if let kept = resumed {
                controller.markTouched()
                let changed = kept.schemaHash != nil && kept.schemaHash != setup.layer.schemaHash
                model.message = String(localized: changed ? "edit_resumed_changed_form" : "edit_resumed")
                // The engine checks a file's size and type from what the device knows, so the kept edit's files are read in.
                if let support = model.attachmentSupport, let answers = resumed?.answers {
                    for slot in session.blobSlots(answers) {
                        let ids = AnswerCodec.toBlobIds(ResponsePath.get(answers, slot.path))
                        if !ids.isEmpty { for (k, v) in await support.facts(ids) { session.blobFacts[k] = v } }
                    }
                }
            }
            model.watch()
        }
        return model
    }

    /// Write a draft row holding only the placed geometry and fix, with no answers. Best effort: nothing here
    /// may stop the form from opening.
    static func checkpoint(_ setup: FormCaptureSetup, schemaHash: String?, db: FieldDatabase) async {
        await checkpoint(featureId: setup.featureId, collectionId: setup.collection.id, dataLayerId: setup.layer.dataLayerId,
                         layerKey: setup.layer.layerKey, formId: setup.layer.boundFormItemId ?? setup.layer.layerKey,
                         geometry: setup.geometry, fix: setup.fix, scope: setup.scope, schemaHash: schemaHash, db: db,
                         classPreset: setup.classPreset)
    }

    static func checkpoint(featureId: String, collectionId: String, dataLayerId: String, layerKey: String, formId: String,
                           geometry: JSONValue?, fix: GpsFix?, scope: AccountScope, schemaHash: String?, db: FieldDatabase,
                           classPreset: ClassPreset? = nil) async {
        guard geometry != nil else { return }
        let row = DraftRecord(
            id: featureId, collectionId: collectionId, formId: formId, layerKey: layerKey, dataLayerId: dataLayerId,
            responseJson: JSONValue.object(stampPreset(SchemaDrift.stamp([:], hash: schemaHash), classPreset)).jsonString,
            updatedAt: now(), ownerUserId: scope.userId, portal: scope.portal,
            geometryJson: geometry?.jsonString, gpsFixJson: fix?.engineJSON.jsonString)
        try? await db.saveDraft(row)
    }

    private static func stampPreset(_ response: JSONObject, _ preset: ClassPreset?) -> JSONObject {
        guard let preset else { return response }
        var out = response
        out[ClassPreset.key] = preset.json
        return out
    }

    // MARK: the form's schema

    static func schema(for layer: LayerRecord, db: FieldDatabase, engine: FieldEngine) async throws -> (JSONObject, Int?) {
        if let formId = layer.boundFormItemId {
            guard let form = try await db.form(id: formId), case .object(let o)? = JSONValue.parse(form.schemaJson) else {
                throw FormEngineError(message: "Form \(formId) is not on this device. Download the collection again.")
            }
            return (o, form.requiredEngineVersion)
        }
        // The same form the web builds for a layer with none bound.
        let fields = JSONValue.parse(layer.fieldsJson) ?? .array([])
        let args: JSONValue = .object([
            "layer": .object(["key": .string(layer.layerKey), "label": .string(layer.label), "fields": fields]),
            "options": .object(["dataLayerId": .string(layer.dataLayerId), "formId": .string(layer.layerKey)]),
        ])
        guard case .object(let o) = try await engine.callJSON("form.fromLayer", args) else {
            throw FormEngineError(message: "form.fromLayer returned a non-object")
        }
        return (o, nil)
    }

    /// A select question's choices come from its pick list: put them in before the engine or the screen sees the form.
    static func resolvePickLists(_ schema: JSONObject, db: FieldDatabase, scope: AccountScope?, fetch: ((String) async -> PickListRefs.Fetched?)? = nil) async throws -> JSONObject {
        let ids = PickListResolver.referencedIds(schema)
        // With no signed-in account no list is anyone's to read.
        guard let scope, !ids.isEmpty else { return schema }
        // Waited for once for the whole form, however many lists it has.
        let moved = await PickListRefs.moveDone(db)
        // A list the phone does not hold (its fetch failed in the download, or the form changed since) is asked for now.
        if let fetch {
            await PickListRefs.healMissing(ids: Set(ids), have: { (await PickListRefs.read(db: db, scope: scope, id: $0, migrated: moved)) != nil }, fetch: fetch,
                                           store: { id, data in
                try? await db.upsert(FormRecord(id: PickListRefs.key(scope, id), schemaJson: data.jsonString, requiredEngineVersion: nil,
                                                cachedAt: ISO8601DateFormatter().string(from: Date())))
            })
        }
        var lists: [String: [FormChoice]] = [:]
        for id in ids {
            guard let row = await PickListRefs.read(db: db, scope: scope, id: id, migrated: moved), case .object(let data)? = JSONValue.parse(row.schemaJson) else { continue }
            lists[id] = PickListResolver.choicesOf(data)
        }
        return PickListResolver.resolve(schema, lists: lists)
    }

    /// The engine refused the form and a required choice question waits only for a pick list the phone lacks. Ask for those
    /// lists: if they all arrived the form takes their choices (the answers so far kept; a new record is saved as a draft
    /// first) and the person answers as usual. If not, a new record is kept as a draft and the person is told so, in plain
    /// words; an edit has no draft, so it is told the change is not saved yet. The engine's own messages stay on the form.
    /// Android `FormCaptureViewModel.healAfterRefusal`.
    private func healAfterRefusal() async {
        let ids = WebOnlyQuestions.listsWaitedFor(WebOnlyQuestions.of(controller.model, controller.snapshot))
        if ids.isEmpty { return }
        let db = self.db
        let moved = await PickListRefs.moveDone(db)
        if let fetch = fetchPickList {
            await PickListRefs.healMissing(ids: ids, have: { (await PickListRefs.read(db: db, scope: setup.scope, id: $0, migrated: moved)) != nil },
                                           fetch: fetch, store: { id, data in
                try? await db.upsert(FormRecord(id: PickListRefs.key(setup.scope, id), schemaJson: data.jsonString, requiredEngineVersion: nil,
                                                cachedAt: ISO8601DateFormatter().string(from: Date())))
            })
        }
        await persist()
        var arrived = true
        for id in ids {
            if await PickListRefs.read(db: db, scope: setup.scope, id: id, migrated: moved) == nil { arrived = false }
        }
        if arrived {
            var lists: [String: [FormChoice]] = [:]
            for id in controller.session.pendingPickListIds {
                guard let row = await PickListRefs.read(db: db, scope: setup.scope, id: id, migrated: moved), case .object(let data)? = JSONValue.parse(row.schemaJson) else { continue }
                lists[id] = PickListResolver.choicesOf(data)
            }
            controller.session.fillPickLists(lists)
            controller.choicesChanged()
            return
        }
        message = String(localized: setup.editing == nil ? "form_saved_draft_list" : "form_edit_list_missing")
    }

    // MARK: the draft

    /// Write the draft after the answers settle, so typing is not a write per key.
    private func watch() {
        if let qid = locationQuestionId {
            locationSub = controller.$snapshot.dropFirst().sink { [weak self] snap in
                guard let self else { return }
                let value = snap.response[qid]
                if value == self.lastLocationAnswer { return }
                self.lastLocationAnswer = value
                self.locationAnswered(value)
            }
        }
        sub = controller.$snapshot
            .dropFirst()
            .debounce(for: .milliseconds(400), scheduler: DispatchQueue.main)
            .sink { [weak self] _ in
                guard let self else { return }
                self.persistTask = Task { await self.persist() }
            }
    }

    /// "Use my location" took this fix for the Location question.
    func tookReceiverFix(_ fix: GpsFix) { receiverFix = fix }

    /// The Location question was answered (placed by the form only). An answer that is exactly the receiver's last fix
    /// was taken with "Use my location": the fix rides with the record so its accuracy is stored and flagged, and a fix
    /// looser than the requirement asks first. Typed coordinates carry no fix: the point counts as hand-placed.
    private func locationAnswered(_ value: JSONValue?) {
        guard let fix = receiverFix, FormPlacement.matches(value, lat: fix.lat, lng: fix.lon) else {
            setup.fix = nil
            return
        }
        Task { @MainActor in
            let collectionM = GpsRequirement.requiredM(dataJson: setup.collection.dataJson)
            let verdict = try? await gps.judge(accuracyM: fix.accuracyM, collectionM: collectionM, userM: userRequiredM())
            // The person may have typed over the fix while it was judged: a late verdict must not put it back.
            if !FormPlacement.matches(lastLocationAnswer, lat: fix.lat, lng: fix.lon) { return }
            if let verdict, verdict.flag, let required = verdict.requiredM {
                setup.fix = nil
                accuracyWarning = AccuracyWarning(fix: fix, requiredM: required)
            } else {
                setup.fix = fix
                await persist()
            }
        }
    }

    /// Paths and areas being drawn, by question path: kept here so backing out of the map or a call does not lose the points
    /// ("Continue drawing"). Dropped when the person finishes the shape or the record is sent.
    @Published private(set) var shapeDrafts: [String: [LatLon]] = [:]

    func holdShapeDraft(_ path: String, _ vertices: [LatLon]?) {
        let first = shapeDrafts.isEmpty
        if let vertices { shapeDrafts[path] = vertices } else { shapeDrafts.removeValue(forKey: path) }
        scheduleShapeSave()
        // A new record with nothing else in it yet still needs its draft, or the points have nothing to come back to.
        if first, vertices != nil { Task { await persist() } }
    }

    /// Walking a path or area: owned here, not by the map screen, so it goes on with the phone locked or another app open.
    private(set) var walker: ShapeWalker?
    private var shapeFile: ShapeDraftFile?
    private var shapeSave: Task<Void, Never>?

    /// Set up walking once the screen has the receiver and the account: the walk reads fixes itself and keeps background
    /// location on while it runs, and the drawings are saved as they come so the app being killed does not lose a walk.
    func attachWalking(location: LocationService, settings: AppSettings, account: String?) {
        guard walker == nil else { return }
        walker = ShapeWalker(
            source: location,
            startKeepAlive: { [weak location] in location?.startKeepAlive(owner: "shape") ?? false },
            stopKeepAlive: { [weak location] in location?.stopKeepAlive(owner: "shape") },
            // The map lets go of the receiver when the app leaves the front; the walk keeps its own claim for as long as it runs.
            acquire: { [weak location] in
                guard let location else { return {} }
                let hold = location.hold()
                let fast = location.requestFastUpdates()
                return { hold.release(); fast.release() }
            },
            onStarted: { [weak self] _ in Task { await self?.persist() } },
            owner: setup.scope.userId,
            requiredAccuracyM: { [weak self] in
                guard let self else { return nil }
                let collectionM = GpsRequirement.requiredM(dataJson: self.setup.collection.dataJson)
                return try? await self.gps.judge(accuracyM: nil, collectionM: collectionM, userM: self.userRequiredM()).requiredM
            },
            policy: { StreamPolicy(distanceM: settings.streamDistanceM, intervalMs: settings.streamIntervalMs, maxAccuracyM: StreamPolicy.fallbackMaxAccuracyM) },
            onPoints: { [weak self] key, points in self?.holdShapeDraft(key, points) }
        )
        guard let account, let dir = try? FieldDatabase.supportDirectory().appendingPathComponent("shape-drafts", isDirectory: true) else { return }
        let scope = setup.editing == nil ? "new-\(id)" : "edit-\(setup.collection.id)-\(setup.layer.layerKey)-\(id)"
        let file = ShapeDraftFile.forScope(dir: dir, scopeId: scope, owner: account)
        shapeFile = file
        // What an earlier run left is offered as "Continue drawing"; points drawn since this screen opened win.
        for (key, points) in file.read() where shapeDrafts[key] == nil { shapeDrafts[key] = points }
    }

    /// The first point after a quiet spell schedules a save, which writes whatever is held by then.
    private func scheduleShapeSave() {
        guard shapeFile != nil, shapeSave == nil else { return }
        shapeSave = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            guard let self else { return }
            self.shapeSave = nil
            self.shapeFile?.write(self.shapeDrafts)
        }
    }

    /// Write the drawings now (a walk stopped, the screen is closing).
    func flushShapeDrafts() {
        shapeSave?.cancel()
        shapeSave = nil
        shapeFile?.write(shapeDrafts)
    }

    /// Forget the saved drawings for good: the record was sent or its draft deleted.
    func discardShapeDrafts() {
        shapeSave?.cancel()
        shapeSave = nil
        shapeDrafts = [:]
        walker?.stop()
        shapeFile?.delete()
    }

    /// The accuracy the collection (or the person's stricter setting) asks for when `fix` is looser than it, else nil
    /// (also nil when the rule cannot be read). "Add my location" on a path or area says so when it is.
    func looseRequirement(for fix: GpsFix) async -> Double? {
        let collectionM = GpsRequirement.requiredM(dataJson: setup.collection.dataJson)
        guard let verdict = try? await gps.judge(accuracyM: fix.accuracyM, collectionM: collectionM, userM: userRequiredM()), verdict.flag else { return nil }
        return verdict.requiredM
    }

    /// The kind of shape a question draws, from the form as the engine sees it.
    func shapeKind(_ path: String) -> GeometryKind? {
        var leaf = path.split(separator: ".").last.map(String.init) ?? path
        if let bracket = leaf.firstIndex(of: "[") { leaf = String(leaf[..<bracket]) }
        return controller.model.find(leaf).flatMap { ShapeAnswer.kind(of: $0.type) }
    }

    /// The area buffer question at `path`, or nil when it is another kind of question.
    func bufferQuestion(_ path: String) -> FormQuestion? {
        var leaf = path.split(separator: ".").last.map(String.init) ?? path
        if let bracket = leaf.firstIndex(of: "[") { leaf = String(leaf[..<bracket]) }
        return controller.model.find(leaf).flatMap { $0.type == "area-buffer" ? $0 : nil }
    }

    /// The route question at `path`, or nil when it is another kind of question.
    func routeQuestion(_ path: String) -> FormQuestion? {
        var leaf = path.split(separator: ".").last.map(String.init) ?? path
        if let bracket = leaf.firstIndex(of: "[") { leaf = String(leaf[..<bracket]) }
        return controller.model.find(leaf).flatMap { $0.type == "route" ? $0 : nil }
    }

    /// The pick-a-feature question at `path`, or nil when it is another kind of question.
    func pickQuestion(_ path: String) -> FormQuestion? {
        var leaf = path.split(separator: ".").last.map(String.init) ?? path
        if let bracket = leaf.firstIndex(of: "[") { leaf = String(leaf[..<bracket]) }
        return controller.model.find(leaf).flatMap { $0.type == "pick-feature" ? $0 : nil }
    }

    /// The raw answer the question holds now (a buffer this phone may not be able to read whole is kept as it is).
    func storedAnswer(_ path: String) -> JSONValue? { ResponsePath.get(controller.snapshot.response, path) }

    /// The points the question holds now.
    func storedShape(_ path: String) -> [LatLon] {
        guard let kind = shapeKind(path) else { return [] }
        return ShapeAnswer.vertices(kind, ResponsePath.get(controller.snapshot.response, path))
    }

    /// The finished path or area (nil clears it): it becomes the answer, and the kept points are let go.
    func shapeDrawn(_ path: String, answer: JSONValue?) {
        holdShapeDraft(path, nil)
        controller.answer(path, answer)
    }

    /// The point picked on the map for a Location question: hand-placed, so it carries no receiver fix.
    func pickedOnMap(_ questionId: String, lat: Double, lng: Double) {
        receiverFix = nil
        controller.answer(questionId, AnswerCodec.geopoint(latText: String(lat), lngText: String(lng)))
    }

    /// Where the pick-on-map sheet opens: the question's answer, else nil (the screen then tries the receiver's fix).
    func pickerStart(_ questionId: String) -> (lat: Double, lng: Double)? {
        let t = AnswerCodec.geopointText(controller.snapshot.response[questionId])
        guard let lat = Double(t.lat), let lng = Double(t.lng) else { return nil }
        return (lat, lng)
    }

    /// Take the loose fix anyway; the record is stored flagged for review.
    func captureAnyway() {
        guard let w = accuracyWarning else { return }
        accuracyWarning = nil
        setup.fix = w.fix
        Task { await persist() }
    }

    /// Take the loose fix back out of the answer, to try for a better one.
    func waitForBetterFix() {
        accuracyWarning = nil
        receiverFix = nil
        if let qid = locationQuestionId { controller.answer(qid, nil) }
    }

    /// Where this record's unsaved edit is kept.
    private var editDraftKey: String {
        EditDraft.key(scope: setup.scope, collectionId: setup.collection.id, dataLayerId: setup.layer.dataLayerId,
                      layerKey: setup.layer.layerKey, globalId: setup.featureId)
    }

    /// The id of this edit, written into every row it keeps (see `DraftGuard`).
    private var editId = UUID().uuidString
    private var toldElsewhere = false

    private var draftTail: String {
        EditDraft.tail(scope: setup.scope, collectionId: setup.collection.id, dataLayerId: setup.layer.dataLayerId,
                       layerKey: setup.layer.layerKey, globalId: setup.featureId)
    }

    /// What `persistEdit` and a save do about another version standing where this screen writes: it is left alone, and the person is told once.
    private func noteWhereKept(_ placed: DraftPlace) {
        if placed != .here, !toldElsewhere {
            toldElsewhere = true
            message = String(localized: "edit_draft_elsewhere")
        }
    }

    /// Remove this screen's own kept edit; another version that stands in its place stays.
    private func dropKeptEdit() async {
        if let placed = try? await db.placeEditDraft(key: editDraftKey, tail: draftTail, mine: editId, draft: nil, at: Self.now()) { noteWhereKept(placed) }
    }

    /// Keep the edit in progress, so it is still there after the app closes. The files taken in it stay held with it.
    private func persistEdit() async {
        guard !closed, !saving, !draftUnreadable, controller.ready, let editing = setup.editing, controller.touched else { return }
        let draft = EditDraft(answers: controller.snapshot.response, original: editing.original, base: editing.baseObservationId,
                              schemaHash: draftHash ?? setup.layer.schemaHash, entryIds: controller.snapshot.entryIds,
                              entryLineage: controller.snapshot.entryLineage)
        if let placed = try? await db.placeEditDraft(key: editDraftKey, tail: draftTail, mine: editId, draft: draft, at: Self.now()) { noteWhereKept(placed) }
    }

    /// Beside a kept edit that could not be read, a save sends only the files taken on this screen (never "all but the ones the
    /// broken row names"). Nil otherwise: every held file of the record belongs to this edit.
    private func onlyThisScreen(_ newFiles: [String: [String]]) -> Set<String>? {
        guard draftUnreadable else { return nil }
        return Set(newFiles.values.flatMap { $0 } + (attachments?.ids ?? []))
    }

    /// The person confirmed leaving without saving: what the edit kept goes with it when the screen closes.
    func discardEdit() { editDiscarded = true }

    func persist() async {
        if setup.editing != nil { await persistEdit(); return }
        _ = await writeDraft()
    }

    /// Write the draft of a new record. False when the phone could not (the error is shown as a note). An edit
    /// is kept by `persistEdit`, which this does not touch.
    @discardableResult
    func writeDraft() async -> Bool {
        guard setup.editing == nil else { return true }
        guard !closed, controller.ready else { return true }
        let account = setup.scope
        let snap = controller.snapshot
        // A feature placed on the map is worth keeping even with no answers yet: it carries the place, which is
        // the work. Only a draft with neither is not.
        if snap.response.isEmpty && setup.geometry == nil && shapeDrafts.isEmpty {
            do { try await db.deleteDraft(id: setup.featureId); draftKept = false; return true } catch { message = error.localizedDescription; return false }
        }
        let row = DraftRecord(
            id: setup.featureId, collectionId: setup.collection.id, formId: setup.layer.boundFormItemId ?? setup.layer.layerKey,
            layerKey: setup.layer.layerKey, dataLayerId: setup.layer.dataLayerId,
            responseJson: JSONValue.object(withParent(SchemaDrift.stamp(snap.response, hash: capturedHash), entryIds: snap.entryIds, lineage: snap.entryLineage)).jsonString,
            updatedAt: Self.now(), ownerUserId: account.userId, portal: account.portal,
            geometryJson: setup.geometry?.jsonString, gpsFixJson: setup.fix?.engineJSON.jsonString)
        do { try await db.saveDraft(row); draftKept = true; return true } catch { message = error.localizedDescription; return false }
    }

    /// Back, Close and the like on a new record: write the draft first, and close only when it is written.
    /// True when the screen may close. False leaves it open with `leaveFailed` set, so a failed write is never silent.
    func saveBeforeLeaving() async -> Bool {
        if setup.editing != nil || submitted || closed { return true }
        // A second Back while the first still writes does nothing: the screen closes once.
        if leaveInFlight { return false }
        leaveInFlight = true
        defer { leaveInFlight = false }
        // Every attempt starts clear, so a failure always sets the state anew and the alert comes back.
        leaveFailed = false
        chooseParent(nil)
        await waitForClips()
        sub?.cancel()
        await persistTask?.value
        // A slow disk is not a failure: say so after a moment, and keep waiting.
        let slow = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            if !Task.isCancelled { self?.stillSaving = true }
        }
        let saved = await writeDraft()
        slow.cancel()
        stillSaving = false
        if saved { message = nil; return true }
        leaveFailed = true
        // Staying keeps the form: what is typed from here on is written as before.
        watch()
        return false
    }

    /// "Stay" or "Try again" after a failed leave.
    func clearLeaveFailed() { leaveFailed = false }

    /// The response with the parent of a related record, and the class a record was started from, recorded for saving.
    private func withParent(_ response: JSONObject, entryIds: [String: [String]], lineage: String) -> JSONObject {
        var out = response
        if let parent = setup.relatedTo { out[RelatedParent.key] = parent.json }
        if let preset = setup.classPreset { out[ClassPreset.key] = preset.json }
        return EntryIds.stamp(out, entryIds, lineage: lineage)
    }

    /// The wording of a question's kind that `ClassPreset.typed` reads a value by.
    static func presetType(_ q: FormQuestion?) -> String? {
        switch q?.kind {
        case .number: return "number"
        case .integer: return "integer"
        case .boolean: return "boolean"
        default: return nil
        }
    }

    /// A tapped class's value on a field the person could not have answered: not on the form, hidden by its rules, or
    /// read only and left empty. Whatever the form holds for the field wins, so an edit (or a calculation) is kept.
    private func withClassPreset(_ properties: JSONObject) -> JSONObject {
        guard let preset = setup.classPreset else { return properties }
        if let existing = properties[preset.field], existing != .null { return properties }
        let q = controller.session.model.find(preset.field)
        let state = controller.snapshot.states[preset.field]
        if q != nil, state?.visible != false, state?.readOnly != true { return properties }
        var type = Self.presetType(q)
        if q == nil {
            // A styling field the layer no longer has would only plant a stray key: nothing is written.
            guard case .array(let fields)? = JSONValue.parse(setup.layer.fieldsJson),
                  let field = fields.first(where: { $0["name"]?.stringValue == preset.field }) else { return properties }
            type = field["type"]?.stringValue
        }
        var out = properties
        out[preset.field] = preset.typed(fieldType: type)
        return out
    }

    /// The person has read the form change warning: the record now counts as started on this schema.
    func dismissDrift() {
        capturedHash = setup.layer.schemaHash
        driftWarning = false
        Task { await persist() }
    }

    /// Leave with the draft written, so what was typed is kept. The camera and the like arrive later.
    func leave() async {
        walker?.stop()
        flushShapeDrafts()
        // A question left open is answered as Go back, so the save does not wait forever.
        chooseParent(nil)
        // A clip just recorded arrives in this form first; one that ends later takes the late path.
        await waitForClips()
        closing = true
        if setup.editing != nil {
            // Photos taken for an edit that was not saved are not kept.
            sub?.cancel()
            await persistTask?.value
            if submitted {
                // Saved: nothing is kept.
            } else if draftUnreadable {
                // Unreadable: nothing of it is touched, unless the person confirmed the discard.
                if editDiscarded {
                    await attachmentSupport?.deleteHeld()
                    try? await db.deleteForm(id: editDraftKey)
                }
            } else if editDiscarded || !controller.touched {
                // Thrown away, or never changed: the files taken for it go, and so does anything it kept.
                await attachmentSupport?.deleteHeld()
                await dropKeptEdit()
            } else {
                // Left unsaved: the edit and its files stay, and come back when the record's edit is opened again.
                await persist()
            }
            closed = true
            return
        }
        sub?.cancel()
        await persistTask?.value
        await persist()
        closed = true
    }

    /// Throw the feature away: its draft and the answers. The caller has confirmed.
    func discard() async {
        closed = true
        discardShapeDrafts()
        if setup.editing != nil { return }
        sub?.cancel()
        await persistTask?.value
        await photos?.deleteAll()
        try? await db.deleteDraft(id: setup.featureId)
    }

    // MARK: submit

    /// Validate and, when the form is valid, stamp the record and queue the insert, dropping the draft in the same
    /// step. Returns true when queued; an invalid form keeps its messages on the screen and returns false.
    func submit() async -> Bool {
        // A second submit while one runs (voice "done" said twice) sends nothing more: one record, once.
        if saving { return false }
        saving = true
        message = nil
        defer { saving = false }
        // A clip just recorded arrives in this form first; one that ends later takes the late path. A refused submit reopens the form.
        await waitForClips()
        closing = true
        defer { if !closed { closing = false } }
        guard let outcome = await controller.submit() else { return false }
        guard case .valid(_, var properties, var blobs) = outcome else {
            await healAfterRefusal()
            return false
        }
        if let editing = setup.editing {
            // The files the record already held when the form opened are not new: drop them from what the update carries.
            if !sentFileIds.isEmpty {
                for (q, ids) in blobs { blobs[q] = ids.filter { !sentFileIds.contains($0) } }
                for q in controller.session.blobIds {
                    guard case .array(let items)? = properties[q] else { continue }
                    let kept = items.filter { if case .string(let id) = $0 { return !sentFileIds.contains(id) } else { return true } }
                    if kept.count == items.count { continue }
                    if kept.isEmpty { properties.removeValue(forKey: q) } else { properties[q] = .array(kept) }
                }
            }
            return await submitEdit(editing, properties, newFiles: blobs)
        }
        // A record placed by the form's location question takes its geometry from the answer, which is not an attribute.
        if let qid = locationQuestionId {
            guard let point = FormPlacement.point(from: properties[qid]) else {
                message = String(localized: "form_location_required")
                return false
            }
            setup.geometry = point
            properties.removeValue(forKey: qid)
        }
        do {
            // Files for a question the engine pruned (it was hidden) are not part of the record.
            await photos?.deleteQuestionFiles(notIn: Set(blobs.values.flatMap { $0 }))
            var stamped = try await stamped(withClassPreset(properties))
            // The key column is never a question: the record is for the feature it was opened from.
            if let parent = setup.relatedTo { stamped[parent.fkColumn] = .string(parent.parentId) }
            else {
                // A new record placed on the map links itself to the parent it falls in (the layer's link rules). One
                // match fills the key; none or several ask the person. Go back leaves the form as it was.
                guard let linked = try await linkToParent(stamped) else { return false }
                stamped = linked
            }
            // The layer's calculation and check rules: fills what they fill, and a blocking check refuses the save with its
            // message. The portal runs the same rules on every write and has the last word.
            if let ruled = await DeviceRules.run(
                db: db, engine: engine, api: ruleLists, collectionId: setup.collection.id, layer: setup.layer, properties: stamped,
                operation: "create", geometry: setup.geometry) {
                if !ruled.blocked.isEmpty {
                    message = ruled.blocked.joined(separator: " ")
                    return false
                }
                if warnsFirst(ruled, recordKey: JSONValue.object(properties).jsonString) { return false }
                stamped = ruled.properties
            }
            // A file an entry holds is named in its answer by a placeholder until the file has gone up: rules keep only what they know.
            stamped = controller.session.keepEntryFiles(from: properties, to: stamped)
            let row = QueueRecord(
                id: UUID().uuidString, collectionId: setup.collection.id, op: "insert", dataLayerId: setup.layer.dataLayerId,
                layerKey: setup.layer.layerKey, globalId: setup.featureId, geometryJson: setup.geometry?.jsonString,
                propertiesJson: JSONValue.object(stamped).jsonString, queuedAt: Self.now(), schemaHash: setup.layer.schemaHash,
                syncStatus: "pending", failureJson: nil, lastAttemptAt: nil, retryCount: nil, ownerUserId: setup.scope.userId,
                baseObservationId: nil, conflictCurrentJson: nil, portal: setup.scope.portal, mayHaveReachedServer: false)
            closed = true
            sub?.cancel()
            await persistTask?.value
            // Told before the write so a send started by anything else in between already waits out the Undo window.
            onInserted?(row, WebOnlyQuestions.leftBlank(WebOnlyQuestions.of(controller.model, controller.snapshot)))
            do { try await db.enqueueInsert(row, deletingDraft: setup.featureId) } catch { onInsertFailed?(row); throw error }
            submitted = true
            discardShapeDrafts()
            return true
        } catch {
            closed = false
            watch()
            message = error.localizedDescription
            return false
        }
    }

    /// A check that only warns is shown once and lets the same record through on the next save, so the person has seen it and
    /// chose to keep the value (the PWA does the same). True when this save should stop to show the warning.
    private func warnsFirst(_ ruled: DeviceRules.Outcome, recordKey: String) -> Bool {
        guard !ruled.warnings.isEmpty, warnedRecord != recordKey else { return false }
        warnedRecord = recordKey
        message = ruled.warnings.joined(separator: " ") + " " + String(localized: "rules_warn_save_again")
        return true
    }

    /// The properties with the parent's key filled, or nil when the person went back.
    private func linkToParent(_ properties: [String: JSONValue]) async throws -> [String: JSONValue]? {
        // An engine error must not block the save: the portal decides when the device could not.
        guard let result = try? await ParentLinker(db: db, engine: engine)
            .apply(collectionId: setup.collection.id, layer: setup.layer, properties: properties, geometry: setup.geometry, account: setup.scope)
        else { return properties }
        var next = result.properties
        for choice in result.choices {
            parentAsk = ParentAsk(choice: choice, parentName: result.parentNames[choice.ruleId] ?? "")
            let picked: ParentCandidate? = await withCheckedContinuation { parentAnswer = $0 }
            parentAsk = nil
            guard let picked else { return nil }
            next = ParentChoices.apply(next, choice, picked)
        }
        return next
    }

    /// Once the portal client is set: a new record's calculation rules start showing their values as the person picks. The
    /// form does not wait for the pick lists, and an error here never blocks typing.
    func startLiveFill() {
        guard setup.editing == nil else { return }
        let api = ruleLists
        Task { [weak self] in
            guard let self else { return }
            let live = await LiveFill.create(db: self.db, engine: self.engine, api: api, collectionId: self.setup.collection.id, layer: self.setup.layer)
            if !self.closed { self.controller.setLiveFill(live) }
        }
    }

    /// The person's answer to the parent question: a candidate, or nil for Go back.
    func chooseParent(_ picked: ParentCandidate?) {
        parentAnswer?.resume(returning: picked)
        parentAnswer = nil
    }

    /// Queue an update holding only what the edit changed (Android `FeatureEditViewModel.submit`). A cleared answer goes
    /// as an explicit null; nothing changed says so and queues nothing.
    private func submitEdit(_ editing: FormEditContext, _ properties: JSONObject, newFiles: [String: [String]]) async -> Bool {
        let session = controller.session
        let isAnswer = EditDiff.nullable(isQuestion: { session.model.find($0) != nil }, statesAtOpen: controller.statesAtOpen)
        let ids = Set(session.blobIds)
        // A file still on the phone is named in its entry's answer by a placeholder, so a new file changes the answer and the
        // whole group goes; opening and saving with no change leaves the answer as it was.
        var changed = EditDiff.changed(original: editing.original, submitted: properties, isAnswer: isAnswer, isFiles: { ids.contains($0) })
        let addedPhotos = !(attachments?.ids.isEmpty ?? true)
        // Photos added to a photo question go up with the update, which carries them even when no answer changed.
        let addedAnswerPhotos = newFiles.values.contains { !$0.isEmpty }
        // The update carries the descriptors the form opened with for each question that gets new files, so what the
        // portal already holds is kept even when the record is not on this device (a live collection has no cached
        // copy to merge with). The PATCH's base observation id guards against a record that changed since.
        // A file the person took off a question, or a signature drawn again (which replaces the one held), changes what the
        // record keeps for that question. Only a removal made on the screen counts: an answer that is merely missing is
        // never read as one.
        var kept: [String: [JSONValue]] = [:]
        for q in session.blobIds where controller.snapshot.states[q]?.visible != false {
            let drawnAgain = session.model.find(q)?.kind == .signature && !(newFiles[q] ?? []).isEmpty
            guard drawnAgain || controller.removedStored.contains(q) else { continue }
            let now = drawnAgain ? [] : AnswerCodec.storedDescriptors(controller.snapshot.response[q])
            if now != AnswerCodec.storedDescriptors(editing.original[q]) { kept[q] = now }
        }
        for (question, ids) in newFiles where !ids.isEmpty && !question.contains("[") {
            let stored = kept[question] ?? AnswerCodec.storedDescriptors(editing.original[question])
            // A question whose files were all taken off still says so ([]), or the drain would fall back to the cached copy.
            if kept[question] != nil || !stored.isEmpty { changed[question] = .array(stored) }
        }
        // Files taken off with nothing added: the list that is left (an empty one when none is, as Android sends).
        for (question, now) in kept where (newFiles[question] ?? []).isEmpty {
            changed[question] = .array(now)
        }
        guard !changed.isEmpty || addedPhotos || addedAnswerPhotos else {
            message = String(localized: "edit_no_changes")
            return false
        }
        // Calculation and check rules on the record as it will be: a blocking check refuses the save, and what a rule fills
        // joins the update. The portal runs the same rules and has the last word.
        if !changed.isEmpty {
            var merged = editing.original
            for (k, v) in changed { merged[k] = v }
            if let ruled = await DeviceRules.run(
                db: db, engine: engine, api: ruleLists, collectionId: setup.collection.id, layer: setup.layer, properties: merged,
                operation: "update", changedFields: Array(changed.keys)) {
                if !ruled.blocked.isEmpty {
                    message = ruled.blocked.joined(separator: " ")
                    return false
                }
                if warnsFirst(ruled, recordKey: JSONValue.object(changed).jsonString) { return false }
                for k in ruled.changed { changed[k] = ruled.properties[k] ?? .null }
            }
        }
        do {
            // The photos may go now, in the step that queues the update: never before it is a choice, never after,
            // or a pass between the two would send the update without them. Photos alone queue no update; they go up
            // as attachments of the record.
            // Beside a kept edit that could not be read, held files of the record are not this edit's to prune.
            if !draftUnreadable { await photos?.deleteHeldQuestionFiles(notIn: Set(newFiles.values.flatMap { $0 })) }
            let release = BlobRelease(attachments: addedPhotos, formFiles: addedAnswerPhotos, only: onlyThisScreen(newFiles))
            if changed.isEmpty && !addedAnswerPhotos {
                // Photos alone queue no update; they go up as attachments of the record.
                if addedPhotos {
                    try await db.releaseAttachments(collectionId: setup.collection.id, dataLayerId: setup.layer.dataLayerId,
                                                    layerKey: setup.layer.layerKey, globalId: setup.featureId, scope: setup.scope,
                                                    only: onlyThisScreen(newFiles))
                }
                if !draftUnreadable { await dropKeptEdit() }
                closed = true
                submitted = true
                discardShapeDrafts()
                return true
            }
            // No later write of the kept edit may land after the save that removes it (`saving` is already set).
            sub?.cancel()
            await persistTask?.value
            let edit = FeatureEdit(collectionId: setup.collection.id, op: "update", dataLayerId: setup.layer.dataLayerId,
                                   layerKey: setup.layer.layerKey, globalId: setup.featureId, geometry: nil, properties: .object(changed),
                                   schemaHash: setup.layer.schemaHash, scope: setup.scope, baseObservationId: editing.baseObservationId,
                                   releasing: release,
                                   label: FeatureDetails.label(properties: .object(editing.original.merging(changed) { _, new in new }), fieldsJson: setup.layer.fieldsJson),
                                   clearingForm: draftUnreadable ? nil : editDraftKey,
                                   clearingGuard: draftUnreadable ? nil : DraftGuard(tail: draftTail, mine: editId))
            try await FeatureQueue(db: db, engine: FieldEngineFold(engine: engine)).enqueue(edit)
            closed = true
            submitted = true
            return true
        } catch {
            watch()
            message = error.localizedDescription
            return false
        }
    }

    /// The record's properties with the layer's submission columns (`submitted_at`, `submitted_by`) and GPS
    /// columns filled in by the shared engine.
    private func stamped(_ properties: JSONObject) async throws -> JSONObject {
        let fields = JSONValue.parse(setup.layer.fieldsJson) ?? .array([])
        let context: JSONValue = .object(["userId": .string(setup.scope.userId), "capturedAt": .string(Self.now())])
        guard case .object(let submission) = try await engine.callJSON(
            "feature.stamp", .object(["fields": fields, "properties": .object(properties), "context": context])) else {
            throw FormEngineError(message: "feature.stamp returned a non-object")
        }
        let collectionM = GpsRequirement.requiredM(dataJson: setup.collection.dataJson)
        let required = try? await gps.judge(accuracyM: setup.fix?.accuracyM, collectionM: collectionM, userM: userRequiredM()).requiredM
        return try await gps.stampGps(fields: fields, properties: submission, geometry: setup.geometry, fix: setup.fix, requiredAccuracyM: required)
    }

    /// Fractional seconds, so rows queued in the same second still sort in the order they were made.
    static func now() -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.string(from: Date())
    }
}

/// One parent question for the person: the rule's choice and what the parent is called ("Parks"), empty when unknown.
struct ParentAsk: Identifiable {
    let choice: ParentChoice
    let parentName: String
    var id: String { choice.ruleId }
}
