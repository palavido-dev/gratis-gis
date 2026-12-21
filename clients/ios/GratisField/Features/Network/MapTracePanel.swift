// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// The trace tool on a collection's map: a panel across the bottom. It loads the copy of the network saved on the phone
/// straight away when there is one, then checks for a newer version, so a crew with no signal can still work. Once
/// loaded, a tap on the map traces there and the answer shows in the panel.
struct MapTracePanel: View {
    let networkId: String
    /// Where the map was last tapped while the trace is on.
    let tap: NetworkTap?
    /// What the trace draws over the map, written here and shown by the map.
    @Binding var overlay: TraceOverlay
    /// The data layers ("item/layerKey") the collection's copy holds, so a valve's record opens only when its layer is here.
    let layers: Set<String>
    let onClose: () -> Void
    let onShow: (TraceValve) -> Void
    /// Open a valve's record (its layer id, then the valve) over the map.
    let onOpenRecord: (String, TraceValve) -> Void
    @EnvironmentObject private var app: AppModel

    private enum LoadUi: Equatable {
        case loading
        case ready(NetworkInfo, reloadKey: Bool)
        case tooLarge(Int)
        case unavailable
        case noAccess
        case signIn
    }

    @State private var ui: LoadUi = .loading
    @State private var timings: LoadTimings?
    /// The developer's load-timings line, switched by a long press on the trace hint; crews never see it.
    @AppStorage("developer.loadTimings") private var showTimings = false
    @State private var attempt = 0

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("more_trace").font(FieldFont.rowTitle)
                Spacer()
                Button(action: onClose) {
                    FieldIcon(FieldIcons.x).foregroundStyle(Contour.ink)
                        .frame(width: Spacing.touchTarget, height: Spacing.touchTarget)
                }
                .accessibilityLabel(Text("details_close"))
                .accessibilityIdentifier("network.close")
            }
            .padding(.leading, Spacing.gutter)
            content
        }
        .background(Contour.surface0, in: UnevenRoundedRectangle(topLeadingRadius: Radius.lg, topTrailingRadius: Radius.lg))
        .shadow(color: .black.opacity(0.2), radius: 6, y: -1)
        .accessibilityIdentifier("network.panel")
        .task(id: attempt) { await load() }
    }

    @ViewBuilder private var content: some View {
        switch ui {
        case .loading:
            HStack(spacing: Spacing.s12) {
                ProgressView()
                Text("network_loading").font(FieldFont.body)
            }
            .padding(Spacing.gutter).frame(maxWidth: .infinity, alignment: .leading)
        case .ready(let info, let reloadKey):
            VStack(spacing: 0) {
                NetworkTraceBody(networkId: networkId, info: info, reloadKey: reloadKey, tap: tap, overlay: $overlay, layers: layers,
                                 onShow: onShow, onOpenRecord: onOpenRecord, onHintLongPress: { showTimings.toggle() })
                // Where the load's time went, until it is clear which step to speed up.
                if showTimings, let t = timings {
                    Text(verbatim: String(format: String(localized: "network_timings"), Self.secs(t.downloadMs), Self.secs(t.readMs), Self.secs(t.addMs), Self.secs(t.buildMs)))
                        .font(FieldFont.secondary).foregroundStyle(Contour.muted)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s4)
                        .accessibilityIdentifier("network.timings")
                }
            }
        case .tooLarge(let limit):
            message(String(format: String(localized: "network_too_large"), NumberFormatter.localizedString(from: NSNumber(value: limit), number: .decimal)), id: "network.tooLarge")
        case .signIn:
            message(String(localized: "network_sign_in"), id: "network.signIn")
        case .noAccess:
            message(String(localized: "network_no_access"), id: "network.noAccess")
        case .unavailable:
            VStack(alignment: .leading, spacing: Spacing.s12) {
                Text("network_unavailable").font(FieldFont.body).accessibilityIdentifier("network.unavailable")
                Button("network_retry") { attempt += 1 }.buttonStyle(.borderedProminent).accessibilityIdentifier("network.retry")
            }
            .padding(Spacing.gutter).frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func message(_ text: String, id: String) -> some View {
        Text(verbatim: text).font(FieldFont.body)
            .padding(Spacing.gutter).frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier(id)
    }

    private static func secs(_ ms: Int) -> String { String(format: "%.1f", locale: Locale.current, Double(ms) / 1000) }

    private func load() async {
        ui = .loading
        do {
            let loader = try await app.networks.loader()
            if case .ready(let info, _)? = await loader.loadFromCopy(networkId) { ui = .ready(info, reloadKey: true) }
            switch try await loader.refresh(networkId) {
            case .ready(let info, let fromCache):
                timings = await loader.timings
                ui = .ready(info, reloadKey: fromCache)
            case .tooLarge(let limit): ui = .tooLarge(limit)
            case .unavailable: ui = .unavailable
            case .noAccess: ui = .noAccess
            case .signIn: ui = .signIn
            }
        } catch is CancellationError {
            return
        } catch {
            if case .ready = ui { return }
            ui = .unavailable
        }
    }
}

/// The trace of one loaded network: the modes above, the answer below. What it found is drawn over the map (through
/// `overlay`) and goes when this leaves.
struct NetworkTraceBody: View {
    let networkId: String
    let info: NetworkInfo
    let reloadKey: Bool
    let tap: NetworkTap?
    @Binding var overlay: TraceOverlay
    let layers: Set<String>
    let onShow: (TraceValve) -> Void
    let onOpenRecord: (String, TraceValve) -> Void
    /// A long press on the hint: the developer's load-timings line on or off.
    var onHintLongPress: () -> Void = {}
    @EnvironmentObject private var app: AppModel

    private struct LabelKey: Equatable { let id: String; let reload: Bool }
    private struct TraceKey: Equatable { let tap: NetworkTap?; let mode: TraceMode; let reload: Bool; let broken: [String] }

    @State private var labels: [String: String] = [:]
    @State private var mode: TraceMode
    /// Valves the crew found stuck at this spot. A new tap starts clean.
    @State private var broken: [String] = []
    /// Each valve's number for the crew: steady while the same spot and mode are worked, so marking one stuck never renumbers.
    @State private var numbers: [String: Int] = [:]
    @State private var outcome: TraceOutcome?
    @State private var busy = false

    init(networkId: String, info: NetworkInfo, reloadKey: Bool, tap: NetworkTap?, overlay: Binding<TraceOverlay>, layers: Set<String>,
         onShow: @escaping (TraceValve) -> Void, onOpenRecord: @escaping (String, TraceValve) -> Void, onHintLongPress: @escaping () -> Void = {}) {
        self.networkId = networkId
        self.info = info
        self.reloadKey = reloadKey
        self.tap = tap
        _overlay = overlay
        self.layers = layers
        self.onShow = onShow
        self.onOpenRecord = onOpenRecord
        self.onHintLongPress = onHintLongPress
        // Sewer and storm lines open on Downstream; a water network has no direction, so it opens on Shut off.
        _mode = State(initialValue: info.kind == "water" ? .shutOff : .downstream)
    }

    private var modes: [TraceMode] { info.kind == "water" ? [.shutOff, .connected] : TraceMode.allCases }

    private func label(_ m: TraceMode) -> LocalizedStringKey {
        switch m {
        case .shutOff: return "network_mode_shut_off"
        case .connected: return "network_mode_connected"
        case .upstream: return "network_mode_upstream"
        case .downstream: return "network_mode_downstream"
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            Picker("", selection: $mode) {
                ForEach(modes, id: \.self) { m in Text(label(m)).tag(m) }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s8)
            .accessibilityIdentifier("network.modes")
            panel
        }
        .task(id: LabelKey(id: networkId, reload: reloadKey)) { await loadLabels() }
        .onChange(of: mode) { _ in numbers = [:] }
        .onChange(of: tap) { _ in broken = []; numbers = [:] }
        .task(id: TraceKey(tap: tap, mode: mode, reload: reloadKey, broken: broken)) { await runTrace() }
        .onChange(of: outcome) { _ in publish() }
        .onChange(of: tap) { _ in publish() }
        .onDisappear { overlay = .empty }
    }

    /// What the trace found, over the map: the pipes in orange, the valves to close in red, the tapped spot ringed.
    private func publish() {
        overlay = TraceOverlay(highlight: found?.highlight,
                               close: found.flatMap { $0.mode == .shutOff ? Self.closeJson($0.toClose) : nil },
                               tap: tap)
    }

    private var found: TraceFound? {
        if case .found(let f)? = outcome { return f }
        return nil
    }

    static func closeJson(_ valves: [TraceValve]) -> String {
        let features = valves.map { "{\"type\":\"Feature\",\"geometry\":{\"type\":\"Point\",\"coordinates\":[\($0.lon),\($0.lat)]},\"properties\":{}}" }
        return "{\"type\":\"FeatureCollection\",\"features\":[" + features.joined(separator: ",") + "]}"
    }

    private func loadLabels() async {
        do {
            let loader = try await app.networks.loader()
            guard let url = await loader.copyURL(networkId) else { labels = [:]; return }
            labels = try await NetworkLabels.read(url: url, valveLabelField: info.valveLabelField)
        } catch {
            labels = [:]
        }
    }

    /// A new tap or mode cancels the one still running, so an old answer never lands on a newer question.
    private func runTrace() async {
        guard let at = tap else { return }
        // The old answer goes at once: a crew must never read it as the answer for the new spot.
        outcome = nil
        busy = true
        defer { busy = false }
        guard let engine = app.networks.engine() else { outcome = .failed; return }
        do {
            let answer = try await engine.trace(key: networkId, request: traceRequest(mode: mode, lat: at.lat, lon: at.lon, reachMetres: at.reachMetres, brokenValves: broken))
            if Task.isCancelled { return }
            outcome = parseTrace(mode: mode, answer: answer)
            if case .found(let f)? = outcome { numbers = nextValveNumbers(numbers, f) }
        } catch {
            if Task.isCancelled { return }
            outcome = .failed
        }
    }

    private var panel: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Spacing.s8) {
                if tap == nil {
                    Text("network_click_hint").font(FieldFont.body).accessibilityIdentifier("network.hint")
                        .onLongPressGesture { onHintLongPress() }
                } else if outcome == nil {
                    Text("network_tracing").font(FieldFont.body)
                } else if outcome == .noPipe {
                    Text("network_no_pipe").font(FieldFont.body).accessibilityIdentifier("network.noPipe")
                } else if outcome == .failed {
                    Text("network_trace_failed").font(FieldFont.body).accessibilityIdentifier("network.traceFailed")
                } else if let f = found {
                    answer(f)
                }
            }
            .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s8)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxHeight: 280)
        .fixedSize(horizontal: false, vertical: true)
    }

    /// Whether a valve's record can open from here: the collection's copy holds the valves layer.
    private var recordsHere: Bool {
        guard let valves = info.valvesLayer else { return false }
        return layers.contains(valves.layerId)
    }

    /// The valves layer missing from the collection's copy: say why there is no Open record.
    private var recordsMissing: Bool { info.valvesLayer != nil && !recordsHere }

    private func openRecord(_ v: TraceValve) {
        guard let valves = info.valvesLayer else { return }
        onOpenRecord(valves.layerId, v)
    }

    private func show(_ v: TraceValve) { onShow(v) }

    @ViewBuilder private func answer(_ f: TraceFound) -> some View {
        let km = NumberFormatter.localizedString(from: NSNumber(value: Int(f.lengthMetres.rounded())), number: .decimal)
        Text(verbatim: String(format: String(localized: "network_summary"), f.pipeCount, km))
            .font(FieldFont.rowTitle).accessibilityIdentifier("network.answer")
        if recordsMissing {
            Text("network_records_not_here").font(FieldFont.secondary).foregroundStyle(Contour.muted)
                .accessibilityIdentifier("network.recordsNotHere")
        }
        if f.mode == .shutOff {
            valveSection("network_to_close", f.toClose, f, count: true, canMarkStuck: true)
            valveSection("network_widened", f.widenedAcross, f, onlyUndo: true)
            valveSection("network_already_closed", f.alreadyClosed, f)
            valveSection("network_end_of_line", f.endOfLine, f)
            ForEach(Array(f.warnings.enumerated()), id: \.offset) { _, w in
                let who = f.valveName(w.valveId, labels: labels, numbers: numbers)
                HStack {
                    Text(verbatim: warningText(w, who)).font(FieldFont.secondary).foregroundStyle(Contour.danger)
                    Spacer()
                    if let v = f.valve(w.valveId) {
                        Button("network_show_on_map") { show(v) }.font(FieldFont.secondary)
                    }
                }
            }
            Text("network_not_included").font(FieldFont.secondary).foregroundStyle(Contour.muted)
        }
    }

    private func warningText(_ w: TraceWarning, _ who: String) -> String {
        switch w {
        case .ambiguous: return String(format: String(localized: "network_warn_ambiguous"), who)
        case .endOfLineGap(_, let distance, _, _):
            return String(format: String(localized: "network_warn_gap"), who, String(format: "%.1f", distance))
        }
    }

    @ViewBuilder private func valveSection(_ key: LocalizedStringKey, _ valves: [TraceValve], _ f: TraceFound, count: Bool = false, canMarkStuck: Bool = false, onlyUndo: Bool = false) -> some View {
        if count || !valves.isEmpty {
            if count {
                Text(verbatim: String(format: String(localized: "network_to_close"), valves.count)).font(FieldFont.rowTitle)
            } else {
                Text(key).font(FieldFont.rowTitle)
            }
            ForEach(valves, id: \.id) { v in
                HStack {
                    Text(verbatim: f.valveName(v.id, labels: labels, numbers: numbers)).font(FieldFont.body)
                    Spacer()
                    Button("network_show_on_map") { show(v) }.font(FieldFont.secondary)
                    if recordsHere {
                        Button("network_open_record") { openRecord(v) }.font(FieldFont.secondary)
                            .accessibilityIdentifier("network.record.\(v.id)")
                    }
                    if canMarkStuck || (onlyUndo && broken.contains(v.id)) {
                        Button(LocalizedStringKey(broken.contains(v.id) ? "network_turns_after_all" : "network_wont_turn")) { toggleStuck(v.id) }
                            .font(FieldFont.secondary).accessibilityIdentifier("network.stuck.\(v.id)")
                    }
                }
            }
        }
    }

    private func toggleStuck(_ id: String) {
        if let i = broken.firstIndex(of: id) { broken.remove(at: i) } else { broken.append(id) }
    }
}
