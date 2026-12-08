// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// The add button, the layer picker, the crosshair and the placing bar on top of the map. Everything it shows
/// comes from `CaptureModel`; it places nothing itself.
struct CaptureOverlay: View {
    @ObservedObject var model: CaptureModel
    @ObservedObject var location: LocationService
    /// Where the map is looking, for the crosshair commit.
    let center: LatLon?
    @State private var fastHold: LocationHold?
    @EnvironmentObject private var settings: AppSettings

    var body: some View {
        ZStack {
            if model.phase == .placing {
                Image(systemName: "plus")
                    .font(.system(size: 28, weight: .light))
                    .foregroundStyle(Contour.ink)
                    .shadow(color: .white, radius: 2)
                    .accessibilityLabel(Text("capture_reticle"))
                    .allowsHitTesting(false)
            }
            VStack(spacing: 0) {
                if model.phase == .placing { topBar }
                Spacer()
                if model.phase == .placing { bottomBar } else if model.phase == .idle && !model.templates.isEmpty { addButton }
            }
        }
        // Placing, moving and averaging want the receiver at its fastest; the map sitting idle does not.
        .onChange(of: model.phase) { phase in
            if phase == .placing {
                if fastHold == nil { fastHold = location.requestFastUpdates() }
            } else {
                fastHold?.release()
                fastHold = nil
            }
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
            TemplatePicker(model: model).presentationDetents([.medium])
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
                if let t = model.template { Text(verbatim: t.label).font(FieldFont.secondary).foregroundStyle(Contour.ink) }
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
        default: break
        }
    }

    private var gpsText: String {
        switch location.permission {
        case .notDetermined, .denied, .restricted: return String(localized: "capture_gps_no_permission")
        case .approximateOnly: return String(localized: "capture_gps_approximate")
        case .granted:
            guard let fix = location.fix, fix.ageMs(GpsFix.nowElapsedMs()) <= CaptureModel.staleAfterMs else { return String(localized: "capture_gps_waiting") }
            guard let acc = fix.accuracyM else { return String(localized: "capture_gps_accuracy_unknown") }
            return String(format: String(localized: "capture_gps_accuracy"), Self.metres(acc)) + " · " + Self.band(acc)
        }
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
                HStack(spacing: Spacing.s8) {
                    Button { model.placeAtFix() } label: {
                        Text(LocalizedStringKey(t.kind == .point ? "capture_my_location" : "capture_vertex_gps")).frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    Button { model.placeAtCrosshair(center) } label: {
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
            let spacing = Measure.formatLength(model.streamPolicy.distanceM ?? StreamPolicy.defaultDistanceM)
            Text(String(format: String(localized: "capture_stream_status"), state, spacing))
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

    /// Android's `formatMetres`: two decimals under a metre, one under ten, else none.
    static func metresWhole(_ m: Double) -> String {
        let digits = m < 1 ? 2 : (m < 10 ? 1 : 0)
        return m.formatted(.number.precision(.fractionLength(digits)))
    }

    @ViewBuilder
    private func averagingRow(_ a: Averaging) -> some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            if let acc = a.accuracyM {
                Text(String(format: String(localized: "capture_averaging"), a.counted, a.target, Self.metres(acc))).font(FieldFont.secondary)
            } else {
                Text(String(format: String(localized: "capture_averaging_waiting"), a.counted, a.target)).font(FieldFont.secondary)
            }
            if a.rejected > 0 {
                Text(String(format: String(localized: "capture_averaging_skipped"), a.rejected, Self.metres(model.rejectLimitM)))
                    .font(FieldFont.caption).foregroundStyle(Contour.muted)
            }
            Button("capture_accept_now") { model.acceptAverage() }.buttonStyle(.borderedProminent)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct TemplatePicker: View {
    @ObservedObject var model: CaptureModel

    /// What to add: one outlined full-width button per layer, "{layer} · {kind}", and Cancel (Android's picker).
    var body: some View {
        ScrollView {
            VStack(spacing: Spacing.s8) {
                Text("capture_pick_title").font(FieldFont.title).foregroundStyle(Contour.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.bottom, Spacing.s4)
                    .accessibilityAddTraits(.isHeader)
                ForEach(model.templates) { t in
                    Button {
                        model.choose(t)
                    } label: {
                        Text(verbatim: t.label + " \u{00B7} ").font(FieldFont.rowTitle) + Text(Self.kindName(t.kind)).font(FieldFont.rowTitle)
                    }
                    .buttonStyle(SecondaryButtonStyle())
                }
                Button(String(localized: "capture_cancel")) { model.cancel() }
                    .font(FieldFont.rowTitle).foregroundStyle(Contour.accent)
                    .frame(maxWidth: .infinity, minHeight: Spacing.touchTarget, alignment: .trailing)
            }
            .padding(Spacing.s24)
        }
        .background(Contour.surface1)
    }

    private static func kindName(_ k: GeometryKind) -> LocalizedStringKey {
        switch k {
        case .point: return "capture_kind_point"
        case .line: return "capture_kind_line"
        case .polygon: return "capture_kind_polygon"
        }
    }
}
