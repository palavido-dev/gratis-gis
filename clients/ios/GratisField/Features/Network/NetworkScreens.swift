// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// The utility networks this person can open.
struct NetworksScreen: View {
    @EnvironmentObject private var router: AppRouter
    @EnvironmentObject private var app: AppModel
    @State private var listing: NetworkHost.Listing?

    var body: some View {
        Group {
            if let shown = listing {
                if shown.entries.isEmpty {
                    Text(shown.fromPhone ? LocalizedStringKey("networks_cant_reach") : LocalizedStringKey("networks_empty"))
                        .font(FieldFont.body).foregroundStyle(Contour.muted)
                        .padding(Spacing.gutter)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                        .accessibilityIdentifier("networks.empty")
                } else {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            if shown.fromPhone {
                                Text("networks_from_phone").font(FieldFont.secondary).foregroundStyle(Contour.muted)
                                    .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s8)
                            }
                            ForEach(shown.entries) { entry in
                                Button { router.push(.network(id: entry.id, title: entry.title)) } label: {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(verbatim: entry.title).font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
                                        if entry.saved {
                                            Text("networks_saved").font(FieldFont.secondary).foregroundStyle(Contour.muted)
                                        }
                                    }
                                    .frame(maxWidth: .infinity, minHeight: 64, alignment: .leading)
                                    .padding(.horizontal, Spacing.gutter)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("networks.row.\(entry.id)")
                                Rectangle().fill(Contour.border).frame(height: 1)
                            }
                        }
                    }
                }
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(Contour.surface0)
        .navigationTitle("networks_title")
        .navigationBarTitleDisplayMode(.inline)
        .task { listing = await app.networks.list() }
    }
}

/// One network. It loads the copy saved on the phone straight away when there is one, then checks for a newer version,
/// so a crew with no signal can still work. Once loaded, the map and the trace.
struct NetworkScreen: View {
    let networkId: String
    let title: String
    /// Set when opened from a collection's map: the collection, and the layers ("item/layerKey") its copy holds.
    var collectionId: String? = nil
    var layers: Set<String> = []
    @EnvironmentObject private var app: AppModel
    /// The network's name, when it was opened from a collection and arrived without one.
    @State private var shownTitle: String?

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
        content
            .background(Contour.surface0)
            .navigationTitle(Text(verbatim: shownTitle ?? title))
            .navigationBarTitleDisplayMode(.inline)
            .task(id: attempt) { await load() }
            .task {
                guard collectionId != nil else { return }
                if let name = await app.networks.list().entries.first(where: { $0.id == networkId })?.title { shownTitle = name }
            }
    }

    @ViewBuilder private var content: some View {
        switch ui {
        case .loading:
            HStack(spacing: Spacing.s12) {
                ProgressView()
                Text("network_loading").font(FieldFont.body)
            }
            .padding(Spacing.gutter).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        case .ready(let info, let reloadKey):
            VStack(spacing: 0) {
                NetworkTraceView(networkId: networkId, info: info, reloadKey: reloadKey, collectionId: collectionId, layers: layers,
                                 onHintLongPress: { showTimings.toggle() })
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
            .padding(Spacing.gutter).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
    }

    private func message(_ text: String, id: String) -> some View {
        Text(verbatim: text).font(FieldFont.body)
            .padding(Spacing.gutter).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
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

/// The map of one loaded network, with the trace modes above it and the answer below.
struct NetworkTraceView: View {
    let networkId: String
    let info: NetworkInfo
    let reloadKey: Bool
    @EnvironmentObject private var app: AppModel
    @EnvironmentObject private var router: AppRouter

    private struct GeometryKey: Equatable { let id: String; let reload: Bool }
    private struct TraceKey: Equatable { let tap: NetworkTap?; let mode: TraceMode; let reload: Bool; let broken: [String] }

    @State private var geometry: NetworkGeometry?
    @State private var mode: TraceMode
    @State private var tap: NetworkTap?
    /// Valves the crew found stuck at this spot. A new tap starts clean.
    @State private var broken: [String] = []
    /// Each valve's number for the crew: steady while the same spot and mode are worked, so marking one stuck never renumbers.
    @State private var numbers: [String: Int] = [:]
    @State private var outcome: TraceOutcome?
    @State private var busy = false
    @State private var focus: MapFocus?
    @State private var focusSerial = 0

    let collectionId: String?
    let layers: Set<String>
    /// A long press on the hint: the developer's load-timings line on or off.
    var onHintLongPress: () -> Void = {}

    init(networkId: String, info: NetworkInfo, reloadKey: Bool, collectionId: String? = nil, layers: Set<String> = [], onHintLongPress: @escaping () -> Void = {}) {
        self.onHintLongPress = onHintLongPress
        self.networkId = networkId
        self.info = info
        self.reloadKey = reloadKey
        self.collectionId = collectionId
        self.layers = layers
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
            ZStack {
                if let geometry {
                    NetworkMapView(geometry: geometry, highlightJson: found?.highlight,
                                   closeJson: found.flatMap { $0.mode == .shutOff ? Self.closeJson($0.toClose) : nil },
                                   tap: tap, focus: focus, onTap: { broken = []; numbers = [:]; tap = $0 })
                        .accessibilityIdentifier("network.map")
                } else {
                    HStack(spacing: Spacing.s12) {
                        ProgressView()
                        Text("network_loading").font(FieldFont.body)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading).padding(Spacing.gutter)
                }
            }
            .frame(maxHeight: .infinity)
            panel
        }
        .task(id: GeometryKey(id: networkId, reload: reloadKey)) { await loadGeometry() }
        .onChange(of: mode) { _ in numbers = [:] }
        .task(id: TraceKey(tap: tap, mode: mode, reload: reloadKey, broken: broken)) { await runTrace() }
    }

    private var found: TraceFound? {
        if case .found(let f)? = outcome { return f }
        return nil
    }

    static func closeJson(_ valves: [TraceValve]) -> String {
        let features = valves.map { "{\"type\":\"Feature\",\"geometry\":{\"type\":\"Point\",\"coordinates\":[\($0.lon),\($0.lat)]},\"properties\":{}}" }
        return "{\"type\":\"FeatureCollection\",\"features\":[" + features.joined(separator: ",") + "]}"
    }

    private func loadGeometry() async {
        do {
            let loader = try await app.networks.loader()
            guard let url = await loader.copyURL(networkId) else { return }
            geometry = try await NetworkGeometry.read(url: url, valveLabelField: info.valveLabelField)
        } catch {
            geometry = nil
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

    /// Whether a valve's record can open from here: opened from a collection whose copy holds the valves layer.
    private var recordsHere: Bool {
        guard collectionId != nil, let valves = info.valvesLayer else { return false }
        return layers.contains(valves.layerId)
    }

    /// Opened from a collection, with the valves layer missing from its copy: say why there is no Open record.
    private var recordsMissing: Bool { collectionId != nil && info.valvesLayer != nil && !recordsHere }

    private func openRecord(_ v: TraceValve) {
        guard let cid = collectionId, let valves = info.valvesLayer else { return }
        app.pendingRecord = PendingRecord(collectionId: cid, layerId: valves.layerId, globalId: v.id, lat: v.lat, lon: v.lon)
        router.pop()
    }

    private func show(_ v: TraceValve) {
        focusSerial += 1
        focus = MapFocus(lat: v.lat, lon: v.lon, serial: focusSerial)
    }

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
                let who = f.valveName(w.valveId, labels: geometry?.valveLabels ?? [:], numbers: numbers)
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
                    Text(verbatim: f.valveName(v.id, labels: geometry?.valveLabels ?? [:], numbers: numbers)).font(FieldFont.body)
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
