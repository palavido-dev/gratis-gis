// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// What the up-front pick check depends on: the answers (which questions show, which are required) and the signal.
private struct PickMissingKey: Equatable {
    let snapshot: JSONObject
    let online: Bool
}

/// A placed feature's form on screen: the form itself, the form-change warning, and the keep-or-discard choice.
/// Back keeps the draft (it is written as the person types); Discard throws the record away after asking.
struct FormCaptureScreen: View {
    @ObservedObject var model: FormCaptureModel
    let title: String
    let location: LocationService
    /// A hands-free session's microphone, and what to do after "point" has saved this record.
    var voiceSession: VoiceMic?
    var onNextPoint: (() -> Void)?
    var voiceStopped: VoiceProblem?
    var onStopShown: (() -> Void)?
    let onDone: () -> Void
    @Environment(\.scenePhase) private var scenePhase
    @EnvironmentObject private var app: AppModel
    @EnvironmentObject private var settings: AppSettings
    /// The Location question being placed on the map, while the sheet is open.
    @State private var pickingKey: String?
    /// The path or area question whose map is open.
    @State private var drawingKey: String?
    /// The required picks whose layer is neither on this phone nor reachable now.
    @State private var pickMissing: [String] = []
    @StateObject private var net = ConnectivityMonitor()
    /// The screen closes once, however many paths (a second Back, a discard during a slow save) ask for it.
    @State private var finished = false
    /// The warning and the related-record banner fold away while the keyboard is up, so the question keeps the room.
    @StateObject private var keyboard = KeyboardWatcher()

    /// A sublayer of a data layer item: the one named, else the first drawn one (as the web picks it).
    private static func sublayer(_ client: PortalClient, _ itemId: String, _ wanted: String?) async -> JSONValue? {
        guard let item = try? await client.getItem(id: itemId) else { return nil }
        let subs = item.data?["layers"]?.arrayValue ?? []
        if let wanted, !wanted.isEmpty { return subs.first { $0["id"]?.stringValue == wanted } }
        return subs.first { $0["geometryType"]?.stringValue != nil } ?? subs.first
    }

    /// Where this form's pick-a-feature questions find their features: the phone's copy for the collection, else the portal.
    private func pickSource() -> PickSource {
        var source = PickSource(db: app.database, collectionId: model.setup.collection.id)
        source.account = app.signedInAs ?? ""
        if let client = app.client {
            source.live = { itemId, wanted, query, bbox in
                guard let sub = await Self.sublayer(client, itemId, wanted), let key = sub["id"]?.stringValue,
                      let body = try? await client.searchLayerFeatures(dataLayerId: itemId, layerKey: key, query: query, limit: PickAnswer.listLimit, bbox: bbox) else { return nil }
                return PickSource.LiveAnswer(layerKey: key, order: PickAnswer.fieldNames(sub["fields"]), body: body)
            }
            let collectionId = model.setup.collection.id
            source.liveOne = { itemId, key, id in
                guard let body = try? await client.featuresByEntity(dataLayerId: itemId, layerKey: key, collectionId: collectionId, globalId: id) else { return nil }
                let sub = await Self.sublayer(client, itemId, key)
                return (body, PickAnswer.fieldNames(sub?["fields"]))
            }
        }
        return source
    }

    /// Back on a new record writes the draft first, and closes only when it is written.
    private func leaveTapped() {
        Task {
            guard await model.saveBeforeLeaving() else { return }
            // A new record that left a draft says so where the person lands; an empty form leaves nothing to mention.
            if model.setup.editing == nil, !model.submitted, model.draftKept { app.showNotice(String(localized: "form_draft_saved")) }
            finish()
        }
    }

    private func finish() {
        guard !finished else { return }
        finished = true
        onDone()
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if model.driftWarning, !keyboard.up {
                    VStack(alignment: .leading, spacing: Spacing.s8) {
                        Text("form_drift_title").font(FieldFont.rowTitle)
                        Text("form_drift_body").font(FieldFont.secondary)
                        Button("form_drift_review") { model.dismissDrift() }.buttonStyle(.bordered)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(Spacing.s12)
                    .background(FieldTone.warn.fill)
                }
                if let parent = model.setup.relatedTo, !keyboard.up {
                    // Which feature this record is for, fixed at the top of the form.
                    Text(verbatim: String(format: String(localized: "related_parent_banner"), parent.title)).font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(Spacing.s12)
                        .background(Contour.surface1)
                        .accessibilityIdentifier("form.related_banner")
                }
                if model.stillSaving {
                    Banner(verbatim: String(localized: "draft_still_saving"), tone: .warn, icon: FieldIcons.alertTriangle).padding(Spacing.s12)
                } else if let message = model.message {
                    Banner(verbatim: message, tone: .danger, icon: FieldIcons.alertTriangle).padding(Spacing.s12)
                }
                FormScreen(
                    controller: model.controller,
                    host: FormHost(currentLocation: { [location] in
                        guard let f = location.fix, f.ageMs(GpsFix.nowElapsedMs()) <= CaptureModel.staleAfterMs else { return nil }
                        model.tookReceiverFix(f)
                        return (f.lat, f.lon)
                    }, pickOnMap: { key in pickingKey = key }, drawShape: { key in drawingKey = key },
                       pickMissing: pickMissing,
                       describePick: { answer in
                           guard let pick = PickAnswer.read(answer) else { return nil }
                           return await pickSource().name(of: pick, online: net.online)
                       },
                       shapeDraftKept: { model.shapeDrafts[$0] != nil }, photos: model.photos, attachments: model.attachments),
                    title: model.setup.editing == nil ? title : String(format: String(localized: "edit_title"), title),
                    submit: { await model.submit() },
                    // An edit says what it does ("Save changes"); a new record also offers a quiet "Save draft" under Submit.
                    submitLabel: model.setup.editing == nil ? nil : String(localized: "form_save_changes"),
                    onSaveDraft: model.setup.editing == nil ? { leaveTapped() } : nil,
                    onClose: { leaveTapped() },
                    onDiscard: model.setup.editing == nil ? { Task { await model.discard(); finish() } } : nil,
                    // An edit is kept when the screen is left; Back asks, and a confirmed discard throws it away.
                    onDiscardEdit: model.setup.editing == nil ? nil : { model.discardEdit() },
                    voiceSession: voiceSession, onNextPoint: onNextPoint,
                    voiceStopped: voiceStopped, onStopShown: onStopShown)
            }
        }
        .background(Contour.surface0.ignoresSafeArea())
        .interactiveDismissDisabled()
        .resignKeyboard(whenTrue: pickingKey != nil || drawingKey != nil)
        // A map to place the point on: opens on the answer or the receiver's fix; "Use this spot" takes the middle of the map.
        .fullScreenCover(isPresented: Binding(get: { pickingKey != nil }, set: { if !$0 { pickingKey = nil } })) {
            if let key = pickingKey {
                let here: LatLon? = model.pickerStart(key).map { LatLon(lat: $0.lat, lon: $0.lng) }
                    ?? location.fix.map { LatLon(lat: $0.lat, lon: $0.lon) }
                MapScreen(collectionId: model.setup.collection.id, repository: app.makeMapRepository(),
                          picker: MapPicker(start: here,
                                            fix: { [location] in
                                                guard let f = location.fix, f.ageMs(GpsFix.nowElapsedMs()) <= CaptureModel.staleAfterMs else { return nil }
                                                return LatLon(lat: f.lat, lon: f.lon)
                                            },
                                            onPick: { at in model.pickedOnMap(key, lat: at.lat, lng: at.lon); pickingKey = nil },
                                            onCancel: { pickingKey = nil }))
            }
        }
        // A required pick whose layer is not here and cannot be reached is said up front, before anything is filled in.
        .task(id: PickMissingKey(snapshot: model.controller.snapshot.response, online: net.online)) {
            let source = pickSource()
            var missing: [String] = []
            for need in WebOnlyQuestions.requiredPicks(model.controller.model, model.controller.snapshot) {
                guard let itemId = need.itemId else { missing.append(need.label); continue }
                if !(await source.reachable(itemId: itemId, layerKey: need.layerKey, online: net.online)) { missing.append(need.label) }
            }
            pickMissing = missing
        }
        // A map to draw a path or area on: opens on the answer, the kept drawing, or the receiver's fix.
        // Leaving the map ends a walk (the points stay); the phone locking or another app opening does not.
        .onChange(of: drawingKey) { if $0 == nil { model.walker?.stop(); model.flushShapeDrafts() } }
        .fullScreenCover(isPresented: Binding(get: { drawingKey != nil }, set: { if !$0 { drawingKey = nil } })) {
            if let key = drawingKey, let kind = model.shapeKind(key) {
                let points = model.shapeDrafts[key] ?? model.storedShape(key)
                let here: LatLon? = points.first ?? location.fix.map { LatLon(lat: $0.lat, lon: $0.lon) }
                MapScreen(collectionId: model.setup.collection.id, repository: app.makeMapRepository(),
                          picker: MapPicker(start: here, onPick: { _ in }, onCancel: { drawingKey = nil },
                                            shape: ShapeDraw(kind: kind, start: points, key: key, walker: model.walker,
                                                             fix: { [location] in
                                                                 guard let f = location.fix, f.ageMs(GpsFix.nowElapsedMs()) <= CaptureModel.staleAfterMs else { return nil }
                                                                 return f
                                                             },
                                                             looseRequirement: { await model.looseRequirement(for: $0) },
                                                             // Unchanged from the answer is not a kept drawing.
                                                             onChange: { model.holdShapeDraft(key, $0 == model.storedShape(key) ? nil : $0) },
                                                             onDone: { model.shapeDrawn(key, answer: ShapeAnswer.answer(kind, $0)); drawingKey = nil },
                                                             onCancel: { drawingKey = nil })))
            } else if let key = drawingKey, let q = model.pickQuestion(key) {
                // A feature of another layer, chosen from a list: nearest first when the receiver has a fix.
                PickFeatureScreen(question: q, source: pickSource(), near: location.fix.map { LatLon(lat: $0.lat, lon: $0.lon) },
                                  onPick: { model.shapeDrawn(key, answer: $0); drawingKey = nil },
                                  onCancel: { drawingKey = nil })
            } else if let key = drawingKey, let q = model.routeQuestion(key) {
                // A route: numbered stops and a way of travelling. It opens on the answer, else the receiver's fix.
                let stored = model.storedAnswer(key)
                let start = RouteAnswer.read(stored)
                let unreadable = stored != nil && stored != .null && start == nil
                let highest = RouteAnswer.maxFor(q.maxWaypoints)
                let offered = RouteAnswer.offered(q.routeProfiles)
                let here: LatLon? = start?.stops.first ?? location.fix.map { LatLon(lat: $0.lat, lon: $0.lon) }
                MapScreen(collectionId: model.setup.collection.id, repository: app.makeMapRepository(),
                          picker: MapPicker(start: here, onPick: { _ in }, onCancel: { drawingKey = nil },
                                            route: RouteDraw(start: start, unreadable: unreadable,
                                                             minStops: RouteAnswer.minFor(q.minWaypoints, max: highest), maxStops: highest,
                                                             offered: offered, startProfile: RouteAnswer.startProfile(q.routeProfile, offered: offered),
                                                             fix: { [location] in
                                                                 guard let f = location.fix, f.ageMs(GpsFix.nowElapsedMs()) <= CaptureModel.staleAfterMs else { return nil }
                                                                 return f
                                                             },
                                                             looseRequirement: { await model.looseRequirement(for: $0) },
                                                             onDone: { stops, profile in model.shapeDrawn(key, answer: RouteAnswer.answer(stops: stops, profile: profile)); drawingKey = nil },
                                                             onClear: { model.shapeDrawn(key, answer: nil); drawingKey = nil },
                                                             onCancel: { drawingKey = nil })))
            } else if let key = drawingKey, let q = model.bufferQuestion(key) {
                // An area buffer: a point and a distance. It opens on the answer, else the receiver's fix.
                let stored = model.storedAnswer(key)
                let start = BufferAnswer.read(stored)
                let unreadable = stored != nil && stored != .null && start == nil
                let limit = BufferAnswer.maxFor(q.maxDistanceMeters)
                let here: LatLon? = start?.point ?? location.fix.map { LatLon(lat: $0.lat, lon: $0.lon) }
                MapScreen(collectionId: model.setup.collection.id, repository: app.makeMapRepository(),
                          picker: MapPicker(start: here, onPick: { _ in }, onCancel: { drawingKey = nil },
                                            buffer: BufferDraw(start: start, unreadable: unreadable,
                                                               startMeters: BufferAnswer.startFor(q.defaultDistanceMeters, limit: limit), limit: limit,
                                                               locked: BufferAnswer.lockedMeters(lock: q.lockDistance, defaultMeters: q.defaultDistanceMeters, questionMax: q.maxDistanceMeters),
                                                               fix: { [location] in
                                                                   guard let f = location.fix, f.ageMs(GpsFix.nowElapsedMs()) <= CaptureModel.staleAfterMs else { return nil }
                                                                   return f
                                                               },
                                                               looseRequirement: { await model.looseRequirement(for: $0) },
                                                               onDone: { model.shapeDrawn(key, answer: $0.map { BufferAnswer.answer($0) }); drawingKey = nil },
                                                               onCancel: { drawingKey = nil })))
            }
        }
        // "Use my location" took a fix looser than the collection's requirement: wait for a better one, or capture anyway.
        .alert(String(localized: "capture_accuracy_title"), isPresented: Binding(get: { model.accuracyWarning != nil }, set: { _ in })) {
            Button(String(localized: "capture_accuracy_wait")) { model.waitForBetterFix() }
            Button(String(localized: "capture_accuracy_anyway"), role: .destructive) { model.captureAnyway() }
        } message: {
            if let w = model.accuracyWarning {
                Text(String(format: String(localized: "capture_accuracy_body"), CaptureOverlay.metres(w.fix.accuracyM), CaptureOverlay.metres(w.requiredM)))
            }
        }
        // A placed record whose location does not decide its parent: which one is it?
        .sheet(item: Binding(get: { model.parentAsk }, set: { if $0 == nil { model.chooseParent(nil) } })) { ask in
            ParentChoiceView(parentName: ask.parentName.isEmpty ? String(localized: "parent_choice_default_name") : ask.parentName,
                             choice: ask.choice, currentLabel: nil,
                             onPick: { model.chooseParent($0) }, onKeepCurrent: { model.chooseParent(nil) }, onCancel: { model.chooseParent(nil) })
        }
        // The draft could not be written when the person left: nothing is closed, and they choose. Every button clears the
        // state first; it is set again only when a new save has failed.
        .alert(String(localized: "draft_save_failed_title"), isPresented: Binding(get: { model.leaveFailed }, set: { _ in })) {
            Button(String(localized: "draft_save_retry")) {
                model.clearLeaveFailed()
                // Let this alert finish closing before a new failure can ask again.
                Task { try? await Task.sleep(nanoseconds: 500_000_000); leaveTapped() }
            }
            Button(String(localized: "draft_save_leave"), role: .destructive) { model.clearLeaveFailed(); finish() }
            Button(String(localized: "draft_save_stay"), role: .cancel) { model.clearLeaveFailed() }
        } message: {
            Text(String(localized: "draft_save_failed_body"))
        }
        // Leaving any other way than Submit or Discard keeps the draft.
        .task { model.attachWalking(location: location, settings: settings, account: await app.accountScope().map { "\($0.userId)|\($0.portal)" }) }
        .onDisappear { Task { await model.leave() } }
        // Going to the background may end in the app being killed: write what is typed now.
        .onChange(of: scenePhase) { phase in
            if phase != .active { Task { await model.persist() } }
        }
    }
}
