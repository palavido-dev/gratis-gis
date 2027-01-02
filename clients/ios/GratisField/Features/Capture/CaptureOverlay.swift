// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// The add button, the layer picker, the crosshair and the placing bar on top of the map. Everything it shows
/// comes from `CaptureModel`; it places nothing itself.
struct CaptureOverlay: View {
    @ObservedObject var model: CaptureModel
    @ObservedObject var location: LocationService
    /// Where the map is looking, for the crosshair commit.
    let center: LatLon?
    /// Reads what the pin would snap to; nil where there is no map to ask.
    var snapProbe: SnapProbe?
    /// Brings the map to a point, so a captured one can be judged against what is around it.
    /// How far a panel across the bottom of the map (the utility network trace) lifts the add button above it.
    var bottomLift: CGFloat = 0
    var onShow: (LatLon) -> Void = { _ in }
    /// Opens another collection's map, so a shape saved there can carry on.
    var onOpenCollection: (String) -> Void = { _ in }
    @State private var fastHold: LocationHold?
    @EnvironmentObject private var settings: AppSettings
    @EnvironmentObject private var router: AppRouter

    /// The shape being drawn, which no layer shows yet: the pin snaps to its earlier vertices and edges, not the last.
    private var drawingShape: Snapping.Shape? {
        guard let t = model.template, t.kind != .point else { return nil }
        return Snapping.drawingShape(model.vertices)
    }

    /// What the pin in the middle of the map would snap to right now; nil when snapping is off or nothing is close.
    private var snapNow: Snapping.Hit? {
        guard settings.snapToFeatures, model.phase == .placing, !model.confirming, let center, let snapProbe else { return nil }
        return snapProbe.hit(at: center, drawing: drawingShape)
    }

    /// Debug builds only: where the pin was and where the vertex was committed, and what it snapped to, so a vertex put on top of
    /// an earlier one is visible in the log. (Coordinates, so this never ships.)
    private func auditPlacement() {
        #if DEBUG
        guard let center else { return }
        let hit = snapNow
        let committed = commitCenter
        MapOpenLog.debugNote("sketch: Add vertex with the pin at \(String(format: "%.9f,%.9f", center.lat, center.lon)), committed at \(committed.map { String(format: "%.9f,%.9f", $0.lat, $0.lon) } ?? "nothing"), snapped to \(hit.map { "\($0.kind)" } ?? "nothing"), \(model.vertices.count) vertices so far")
        #endif
    }

    /// The middle of the map as a commit takes it: rounded, and moved onto what the pin snaps to when snapping is on.
    private var commitCenter: LatLon? {
        guard let snapProbe else { return center.map(Snapping.round) }
        return snapProbe.snapped(center, enabled: settings.snapToFeatures, drawing: drawingShape)
    }

    /// The offer's wording while there is a saved shape to offer. Offered on any collection, naming the one it belongs to; a
    /// shape saved before collections were recorded is offered only where its layer is.
    private var resumeOffer: String? {
        guard let cp = model.resumable, model.phase == .idle, model.openCollection == nil else { return nil }
        let here = model.templates.first { $0.id == cp.templateId }
        if here == nil && cp.collectionId == nil { return nil }
        let name = cp.collectionName ?? ""
        if model.layerGone && here == nil { return String(format: String(localized: "capture_resume_layer_gone"), name) }
        if let here { return String(format: String(localized: "capture_resume_body"), here.label, cp.vertices.count) }
        return String(format: String(localized: "capture_resume_body_elsewhere"), name, cp.vertices.count)
    }

    var body: some View {
        ZStack {
            if model.phase == .placing {
                Reticle(snapped: snapNow != nil)
            }
            VStack(spacing: 0) {
                if model.phase == .placing { topBar }
                Spacer()
                if model.phase == .placing { if model.confirming { confirmBar } else { bottomBar } } else if model.phase == .idle && !model.templates.isEmpty { addButton }
            }
        }
        // A line or polygon left unfinished by a closed or killed app: carry on or let it go.
        .alert(String(localized: "capture_resume_title"), isPresented: Binding(get: { resumeOffer != nil }, set: { _ in }), presenting: resumeOffer) { _ in
            Button(String(localized: "capture_resume_yes")) { model.resume() }
                .accessibilityIdentifier("capture.resume.yes")
            Button(String(localized: "capture_resume_no"), role: .cancel) { model.discardResumable() }
                .accessibilityIdentifier("capture.resume.no")
        } message: { text in Text(verbatim: text) }
        .onChange(of: model.openCollection) { id in if let id { onOpenCollection(id) } }
        // Placing, moving and averaging want the receiver at its fastest; the map sitting idle does not.
        .onChange(of: model.phase) { phase in
            if phase == .placing {
                if fastHold == nil { fastHold = location.requestFastUpdates() }
            } else {
                fastHold?.release()
                fastHold = nil
            }
        }
        .onChange(of: model.confirming) { confirming in
            if confirming, let p = model.vertices.first { onShow(p) }
        }
        .onDisappear {
            fastHold?.release()
            fastHold = nil
            // Leaving the screen must not leave the receiver running in the background.
            model.pauseStream()
            UIApplication.shared.isIdleTimerDisabled = settings.keepScreenOn
        }
        // The phone must not sleep while it follows you.
        .onChange(of: model.stream) { mode in
            UIApplication.shared.isIdleTimerDisabled = mode == .running || settings.keepScreenOn
        }
        .sheet(isPresented: Binding(get: { model.phase == .pickTemplate }, set: { shown in
            // Only a dismissal by the person (swipe down) cancels. Choosing a layer also closes the sheet, because the phase moves
            // on to placing, and newer iOS reports that close to this setter too: cancelling then threw the choice away.
            if !shown && model.phase == .pickTemplate { model.cancel() }
        })) {
            TemplatePicker(model: model).presentationDetents([.fraction(0.75), .large])
        }
        .alert(String(localized: "capture_accuracy_title"), isPresented: Binding(get: { model.accuracyWarning != nil }, set: { _ in })) {
            Button(String(localized: "capture_accuracy_wait")) { model.waitForBetterFix() }
            Button(String(localized: "capture_accuracy_anyway"), role: .destructive) { model.captureAnyway() }
        } message: {
            if let w = model.accuracyWarning {
                Text(String(format: String(localized: "capture_accuracy_body"), Self.metres(w.fix.accuracyM), Self.metres(w.requiredM)))
            }
        }
    }

    /// A distance in metres to one decimal, in the person's own number format ("4,5" in German).
    static func metres(_ m: Double?) -> String { m.map { $0.formatted(.number.precision(.fractionLength(1))) } ?? "?" }

    private var addButton: some View {
        HStack {
            if settings.leftHanded { addFab; Spacer() } else { Spacer(); addFab }
        }
        .padding(Spacing.s16)
        .padding(.bottom, bottomLift)
    }

    private var addFab: some View {
        AddFab(label: "capture_add") {
            // The first tap on Add is when the system asks to read the location, not at launch.
            location.requestPermission()
            model.start()
        }
        .accessibilityIdentifier("capture.add")
    }

    // MARK: placing

    private var topBar: some View {
        VStack(spacing: Spacing.s8) {
            HStack {
                gpsPill
                Spacer()
                if let t = model.template {
                    VStack(alignment: .trailing, spacing: 0) {
                        Text(verbatim: t.rowLabel).font(FieldFont.secondary).foregroundStyle(Contour.ink)
                        // A class row says which layer it adds to.
                        if t.className != nil { Text(verbatim: t.label).font(FieldFont.caption).foregroundStyle(Contour.muted) }
                    }
                }
            }
            if let t = model.template, t.kind != .point {
                HStack {
                    Text(String(format: String(localized: "capture_vertices"), model.vertices.count)).font(FieldFont.secondary)
                    if let size = Measure.describe(t.kind, model.vertices) { Text(verbatim: "· " + size).font(FieldFont.secondary) }
                    Spacer()
                }
            }
            ForEach(Array(model.problems.enumerated()), id: \.offset) { _, p in
                Text(verbatim: Self.problemText(p)).font(FieldFont.caption).foregroundStyle(Contour.danger).frame(maxWidth: .infinity, alignment: .leading)
            }
            if let n = model.notice {
                Text(LocalizedStringKey(n == .noFix ? "capture_notice_no_fix" : "capture_notice_no_center"))
                    .font(FieldFont.caption).foregroundStyle(Contour.danger).frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(Spacing.s12)
        .background(.regularMaterial)
    }

    private var gpsPill: some View {
        Button(action: gpsTapped) {
            Text(verbatim: gpsText).font(FieldFont.secondary).foregroundStyle(Contour.ink)
        }
        .buttonStyle(.plain)
    }

    private func gpsTapped() {
        switch location.permission {
        case .notDetermined: location.requestPermission()
        case .denied, .approximateOnly:
            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
        default: router.push(.locationInstruments)
        }
    }

    private var gpsText: String {
        switch location.permission {
        case .notDetermined, .denied, .restricted: return String(localized: "capture_gps_no_permission")
        case .approximateOnly: return String(localized: "capture_gps_approximate")
        case .granted:
            guard let fix = location.fix, fix.ageMs(GpsFix.nowElapsedMs()) <= CaptureModel.staleAfterMs else { return String(localized: "capture_gps_waiting") }
            guard let acc = fix.accuracyM else { return String(localized: "capture_gps_accuracy_unknown") }
            return Self.accuracyLine(accuracy: acc, receiver: location.receiver?.name)
        }
    }

    /// With an external receiver the accuracy comes first and its (often long) name last, so only the name is ever cut
    /// off (Android `GpsPill`): "±0.02 m · Excellent · Name". The phone's own GPS has no name.
    static func accuracyLine(accuracy acc: Double, receiver: String?) -> String {
        if let receiver, !receiver.isEmpty {
            return String(format: String(localized: "capture_gps_receiver_band"), receiver, Self.metresWhole(acc), Self.band(acc))
        }
        return String(format: String(localized: "capture_gps_accuracy"), Self.metresWhole(acc)) + " · " + Self.band(acc)
    }

    /// The web runtime's bands: 5 m, 15 m and 50 m.
    static func band(_ m: Double) -> String {
        switch m {
        case ...5: return String(localized: "capture_band_excellent")
        case ...15: return String(localized: "capture_band_good")
        case ...50: return String(localized: "capture_band_fair")
        default: return String(localized: "capture_band_poor")
        }
    }

    static func problemText(_ p: GeometryProblem) -> String {
        switch p.code {
        case "too-few-vertices": return String(format: String(localized: "capture_problem_too_few"), p.need ?? 0, p.have ?? 0)
        case "self-intersection": return String(localized: "capture_problem_self_intersection")
        case "zero-area": return String(localized: "capture_problem_zero_area")
        case "ring-not-closed": return String(localized: "capture_problem_not_closed")
        case "engine-error": return String(localized: "capture_problem_engine")
        default: return String(localized: "capture_problem_position")
        }
    }

    private var bottomBar: some View {
        VStack(spacing: Spacing.s8) {
            if let a = model.averaging {
                averagingRow(a)
            } else if let t = model.template {
                if t.kind == .point {
                    Toggle(isOn: $model.averageEnabled) {
                        Text(String(format: String(localized: "capture_average"), FixAverager.defaultTarget)).font(FieldFont.secondary)
                    }
                }
                // A tap on the map brings that spot under the cross, as on Android.
                Text("capture_tap_hint").font(FieldFont.caption).foregroundStyle(Contour.muted)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("capture.tap_hint")
                HStack(spacing: Spacing.s8) {
                    Button { model.placeAtFix() } label: {
                        Text(LocalizedStringKey(t.kind == .point ? "capture_my_location" : "capture_vertex_gps")).frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    Button {
                        auditPlacement()
                        model.placeAtCrosshair(commitCenter)
                    } label: {
                        Text(LocalizedStringKey(t.kind == .point ? "capture_crosshair" : "capture_vertex_here")).frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                }
                .disabled(model.busy)
                if t.kind != .point { streamControls }
            }
            HStack(spacing: Spacing.s8) {
                Button("capture_cancel", role: .cancel) { model.cancel() }
                Spacer()
                Button("capture_undo") { model.undo() }.disabled(model.vertices.isEmpty && model.averaging == nil)
                if let t = model.template, t.kind != .point {
                    Button("capture_finish") { model.finish() }.buttonStyle(.borderedProminent).disabled(model.vertices.isEmpty || model.busy)
                }
            }
        }
        .padding(Spacing.s12)
        .background(.regularMaterial)
        .background(GeometryReader { Color.clear.preference(key: PlacingBarHeightKey.self, value: $0.size.height) })
    }

    /// The confirm step after a point is captured at the fix: Save keeps it, Move here puts it at the crosshair.
    private var confirmBar: some View {
        VStack(spacing: Spacing.s8) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: Spacing.s4) {
                    Text("confirm_title").font(FieldFont.secondary).foregroundStyle(Contour.ink)
                    Text("confirm_hint").font(FieldFont.caption).foregroundStyle(Contour.muted)
                }
                Spacer()
                Button("confirm_cancel", role: .cancel) { model.confirmDiscard() }
                    .accessibilityIdentifier("confirm.cancel")
            }
            ForEach(Array(model.problems.enumerated()), id: \.offset) { _, p in
                Text(verbatim: Self.problemText(p)).font(FieldFont.caption).foregroundStyle(Contour.danger).frame(maxWidth: .infinity, alignment: .leading)
            }
            if model.notice != nil {
                Text("capture_notice_no_center").font(FieldFont.caption).foregroundStyle(Contour.danger).frame(maxWidth: .infinity, alignment: .leading)
            }
            HStack(spacing: Spacing.s8) {
                Button { model.confirmMove(to: commitCenter) } label: { Text("confirm_move").frame(maxWidth: .infinity) }
                    .buttonStyle(.bordered).accessibilityIdentifier("confirm.move")
                Button { model.confirmSave() } label: { Text("confirm_save").frame(maxWidth: .infinity) }
                    .buttonStyle(.borderedProminent).accessibilityIdentifier("confirm.save")
            }
            .disabled(model.busy)
        }
        .padding(Spacing.s12)
        .background(.regularMaterial)
        .background(GeometryReader { Color.clear.preference(key: PlacingBarHeightKey.self, value: $0.size.height) })
    }

    /// Whether the receiver has a recent, precise fix to follow.
    private var gpsReady: Bool {
        guard location.permission == .granted, let fix = location.fix else { return false }
        return fix.ageMs(GpsFix.nowElapsedMs()) <= CaptureModel.staleAfterMs
    }

    /// Stream, pause and resume, and undo of the last seconds, with a line saying what streaming is doing.
    @ViewBuilder
    private var streamControls: some View {
        let streaming = model.stream == .running
        if model.stream != .off {
            let state = String(localized: streaming ? "capture_stream_running" : "capture_stream_paused")
            Text(Self.streamStatus(state: state, policy: model.streamPolicy, imperial: settings.streamFeet))
                .font(FieldFont.caption).frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("capture.stream_status")
            if streaming && !model.streamKeptAlive {
                Text("capture_stream_no_background").font(FieldFont.caption).foregroundStyle(Contour.danger)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if model.streamSkipped > 0 {
                let limit = Self.metresWhole(model.streamPolicy.maxAccuracyM ?? StreamPolicy.fallbackMaxAccuracyM)
                Text(String.localizedStringWithFormat(NSLocalizedString("capture_stream_skipped", comment: ""), model.streamSkipped, limit))
                    .font(FieldFont.caption).foregroundStyle(Contour.muted).frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("capture.stream_skipped")
            }
        }
        StreamSpacingView(model: model)
        HStack(spacing: Spacing.s8) {
            switch model.stream {
            case .off:
                Button { model.startStream() } label: { Text("capture_stream_start").frame(maxWidth: .infinity) }
                    .buttonStyle(.bordered).disabled(!gpsReady || model.busy)
                    .accessibilityIdentifier("capture.stream_start")
            case .running:
                Button { model.pauseStream() } label: { Text("capture_stream_pause").frame(maxWidth: .infinity) }
                    .buttonStyle(.bordered).accessibilityIdentifier("capture.stream_pause")
            case .paused:
                Button { model.resumeStream() } label: { Text("capture_stream_resume").frame(maxWidth: .infinity) }
                    .buttonStyle(.bordered).disabled(!gpsReady || model.busy)
                    .accessibilityIdentifier("capture.stream_resume")
            }
            if model.stream != .off {
                Button { model.undoRecent() } label: {
                    Text(String(format: String(localized: "capture_stream_undo"), Int(CaptureModel.undoWindowMs / 1000))).frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered).disabled(!(model.vertexAt.last.map { $0 != nil } ?? false) || model.busy)
                .accessibilityIdentifier("capture.stream_undo")
            }
        }
    }

    /// The status line: what streaming is doing and when it drops a vertex (distance, time, or whichever comes first).
    static func streamStatus(state: String, policy: StreamPolicy, imperial: Bool?) -> String {
        let dist = policy.distanceM.map { Measure.formatLength($0, imperial: imperial) }
        let time = policy.intervalMs.map { StreamSpacingView.formatSeconds($0) }
        switch (dist, time) {
        case let (d?, t?): return String(format: String(localized: "capture_stream_status_both"), state, d, t)
        case let (nil, t?): return String(format: String(localized: "capture_stream_status_time"), state, t)
        default: return String(format: String(localized: "capture_stream_status"), state,
                               Measure.formatLength(policy.distanceM ?? StreamPolicy.defaultDistanceM, imperial: imperial))
        }
    }

    /// Android's `formatMetres`: two decimals under a metre, one under ten, else none.
    static func metresWhole(_ m: Double) -> String {
        let digits = m < 1 ? 2 : (m < 10 ? 1 : 0)
        return m.formatted(.number.precision(.fractionLength(digits)))
    }

    @ViewBuilder
    private func averagingRow(_ a: Averaging) -> some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            if let acc = a.accuracyM {
                Text(String(format: String(localized: "capture_averaging"), a.counted, a.target, Self.metresWhole(acc))).font(FieldFont.secondary)
            } else {
                Text(String(format: String(localized: "capture_averaging_waiting"), a.counted, a.target)).font(FieldFont.secondary)
            }
            if a.counted == 0 && a.rejected > 0 {
                // Nothing counts: say why and how to carry on, rather than leave the person waiting.
                Text(String(format: String(localized: "capture_averaging_none"), Self.metresWhole(model.rejectLimitM)))
                    .font(FieldFont.caption).foregroundStyle(Contour.warn)
                    .accessibilityIdentifier("capture.averaging_none")
            } else if a.rejected > 0 {
                Text(String(format: String(localized: "capture_averaging_skipped"), a.rejected, Self.metresWhole(model.rejectLimitM)))
                    .font(FieldFont.caption).foregroundStyle(Contour.warn)
                    .accessibilityIdentifier("capture.averaging_skipped")
            }
            Button("capture_accept_now") { model.acceptAverage() }.buttonStyle(.borderedProminent)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// The Collect list: every layer that takes a feature, with a row per class for a layer drawn by unique values and one
/// row for any other, as in Field Maps. The filter matches class words and layer names, so typing narrows the rows and
/// drops a layer with nothing left. Tapping a row starts that layer; a class row also starts its form with the class's
/// value. Same on Android and in the PWA.
private struct TemplatePicker: View {
    @ObservedObject var model: CaptureModel
    @State private var filter = ""

    /// Layers keep the order they came in; so do the classes in each.
    private var groups: [[CaptureTemplate]] {
        var order: [String] = []
        var byLayer: [String: [CaptureTemplate]] = [:]
        for t in model.templates where t.matches(filter) {
            if byLayer[t.layerId] == nil { order.append(t.layerId) }
            byLayer[t.layerId, default: []].append(t)
        }
        return order.compactMap { byLayer[$0] }
    }

    var body: some View {
        let shown = groups
        VStack(spacing: 0) {
            HStack {
                Text("capture_pick_title").font(FieldFont.title).foregroundStyle(Contour.ink)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                Button(String(localized: "capture_cancel")) { model.cancel() }
                    .font(FieldFont.rowTitle).foregroundStyle(Contour.accent)
                    .frame(minHeight: Spacing.touchTarget)
                    .accessibilityIdentifier("capture.template.cancel")
            }
            .padding(.horizontal, Spacing.gutter)
            TextField(String(localized: "capture_pick_filter"), text: $filter)
                .textFieldStyle(.roundedBorder)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s8)
                .accessibilityIdentifier("capture.template.filter")
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if shown.isEmpty {
                        Text("capture_pick_none").font(FieldFont.secondary).foregroundStyle(Contour.muted)
                            .padding(Spacing.gutter).accessibilityIdentifier("capture.template.none")
                    }
                    ForEach(shown, id: \.first!.layerId) { rows in
                        Text(verbatim: rows[0].label).font(FieldFont.caption.weight(.medium)).foregroundStyle(Contour.muted)
                            .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s8)
                            .accessibilityAddTraits(.isHeader)
                        ForEach(rows) { t in
                            Button { model.choose(t) } label: {
                                HStack(spacing: Spacing.s12) {
                                    LegendMark(kind: t.kind, color: t.color).frame(width: 20)
                                    Text(verbatim: t.rowLabel).font(FieldFont.body).foregroundStyle(Contour.ink)
                                    Spacer(minLength: 0)
                                }
                                .padding(.horizontal, Spacing.gutter)
                                .frame(minHeight: 56)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier(t.className == nil ? "capture.template.\(t.layerKey)" : "capture.template.\(t.layerKey).\(t.preset?.value ?? t.className ?? "")")
                        }
                    }
                }
            }
        }
        .padding(.top, Spacing.s16)
        .background(Contour.surface1)
    }
}
