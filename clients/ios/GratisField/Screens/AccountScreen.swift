// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// Account: Preferences now (theme, left-handed, keep the screen on, a stricter
/// GPS accuracy), plus a small diagnostics block with the engine the app runs.
/// Sign-in state and storage arrive with slices I2 and I4.
struct AccountScreen: View {
    @EnvironmentObject private var settings: AppSettings
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var router: AppRouter
    @State private var confirmSignOut = false
    /// Edits of this account still on the phone, for the sign-out words and the hint above the button.
    @State private var unsentEdits = 0
    @State private var unfinishedDrafts = 0
    /// Edits left unfinished on a record, counted with the drafts.
    @State private var unfinishedEdits = 0
    @State private var switchTarget: SavedPortal?
    @State private var gpsText = ""
    @State private var gpsInvalid = false
    @State private var engineLines: [String] = []
    @State private var storage: StorageReport?
    @State private var storageLoaded = false
    @State private var sharedToRemove: SharedMap?
    @State private var savedNetworks: [NetworkHost.SavedCopy] = []
    @State private var networkToRemove: NetworkHost.SavedCopy?
    @State private var basemapCheck: String?
    @State private var basemapChecking = false
    @State private var galleryRefused = false
    @State private var hostedCheck: [String] = []
    @State private var hostedChecking = false
    @StateObject private var net = ConnectivityMonitor()
    @State private var diagnosticsState: DiagnosticsState = .idle
    @State private var diagnosticsFiles: [URL] = []

    private enum DiagnosticsState: Equatable { case idle, working, done, failed(String) }

    var body: some View {
        Form {
            Section {
                if let name = model.signedInAs {
                    HStack {
                        Text("account_session_ok").font(FieldFont.rowTitle)
                        Spacer()
                        Text(name).font(FieldFont.secondary).foregroundStyle(Contour.muted)
                    }
                }
                if let portal = model.portal {
                    Text("\(portal.name) (\(AppVersion.portalLabel(portal.version)))").font(FieldFont.secondary).foregroundStyle(Contour.muted)
                }
                HStack {
                    Text("Field app").font(FieldFont.secondary)
                    Spacer()
                    Text(AppVersion.current).font(FieldFont.secondary).foregroundStyle(Contour.muted)
                        .accessibilityIdentifier("account.app_version")
                }
                NavigationLink("about_title") { AboutScreen() }
                    .accessibilityIdentifier("account.about")
                if unsentEdits > 0 {
                    Text(verbatim: SignOutCopy.hint(unsent: unsentEdits)).font(FieldFont.secondary).foregroundStyle(Contour.warn)
                        .accessibilityIdentifier("account.unsent")
                }
                Button("account_sign_out", role: .destructive) { confirmSignOut = true }
                    .accessibilityIdentifier("account.sign_out")
            }
            if model.fieldPolicy != .default {
                // What the portal and the organization turned off, in plain words.
                Section("account_policy_title") {
                    if !model.fieldPolicy.voiceAllowed {
                        Text("account_policy_voice_off").font(FieldFont.secondary).accessibilityIdentifier("account.policy.voice")
                    } else if model.fieldPolicy.voiceOnDeviceOnly {
                        Text("account_policy_voice_on_device").font(FieldFont.secondary).accessibilityIdentifier("account.policy.voice")
                    }
                    if !model.fieldPolicy.trackLogs {
                        Text("account_policy_tracks_off").font(FieldFont.secondary).accessibilityIdentifier("account.policy.tracks")
                    }
                }
            }
            let others = model.savedPortals.filter { SavedPortals.key($0.url) != SavedPortals.key(model.portalUrl) }
            if !others.isEmpty {
                Section {
                    SavedPortalCards(portals: others, onPick: { switchTarget = $0 }, onForget: model.forgetPortal)
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets())
                } header: {
                    Text("account_portals_title")
                } footer: {
                    Text("account_portals_hint")
                }
                .accessibilityIdentifier("account.portals")
            }
            Section("account_prefs_title") {
                Picker("account_theme", selection: $settings.theme) {
                    ForEach(AppSettings.Theme.allCases) { Text($0.titleKey).tag($0) }
                }
                Toggle(isOn: $settings.leftHanded) { labelWithHint("account_left_handed", "account_left_handed_hint") }
                Toggle(isOn: $settings.snapToFeatures) { labelWithHint("account_snap", "account_snap_hint") }
                    .accessibilityIdentifier("account.snap")
                Toggle(isOn: $settings.keepScreenOn) { labelWithHint("account_keep_awake", "account_keep_awake_hint") }
                Toggle(isOn: $settings.saveToGallery) { labelWithHint("account_save_gallery", "account_save_gallery_hint") }
                    .onChange(of: settings.saveToGallery) { on in
                        // Ask for add-only access now, not in the middle of a survey. Refused: the switch goes back off.
                        if on { Task { if await GalleryCopy.requestAccess() == false { settings.saveToGallery = false; galleryRefused = true } } }
                    }
                    .alert(String(localized: "account_save_gallery"), isPresented: $galleryRefused) {
                        Button(String(localized: "capture_settings_open")) {
                            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                        }
                        Button(String(localized: "camera_done"), role: .cancel) {}
                    }
                Picker(selection: $settings.sendMinutes) {
                    ForEach(SendPolicy.choices, id: \.self) { choice in
                        Text(Self.sendLabel(choice)).tag(choice)
                    }
                } label: {
                    labelWithHint("account_send_mode", "account_send_mode_hint")
                }
                .accessibilityIdentifier("account.send_mode")
                VStack(alignment: .leading, spacing: Spacing.s8) {
                    labelWithHint("account_gps_required", "account_gps_required_hint")
                    HStack {
                        TextField("", text: $gpsText)
                            .keyboardType(.decimalPad)
                            .font(FieldFont.mono)
                            .onSubmit(commitGps)
                            .onChange(of: gpsText) { _ in gpsInvalid = false }
                        Text("m").font(FieldFont.secondary).foregroundStyle(Contour.muted)
                        Button("offline_dismiss", action: commitGps)
                    }
                    if gpsInvalid {
                        Text(String(format: String(localized: "account_gps_required_invalid"),
                                    Self.format(AppSettings.gpsRequiredRange.lowerBound),
                                    Self.format(AppSettings.gpsRequiredRange.upperBound)))
                            .font(FieldFont.caption).foregroundStyle(Contour.danger)
                    }
                }
            }
            Section("account_storage_title") {
                if !storageLoaded {
                    Text("account_storage_loading").font(FieldFont.secondary).foregroundStyle(Contour.muted)
                } else if let storage, storage.totalBytes > 0 {
                    Text(String(format: String(localized: "account_storage_total"), StorageModel.formatBytes(storage.totalBytes)))
                        .font(FieldFont.rowTitle)
                    StorageBar(shares: storage.barShares)
                    legend(StorageBar.colors[0], "account_legend_maps", storage.mapsBytes, id: "account.legend.maps")
                    legend(StorageBar.colors[1], "account_legend_data", storage.dataBytes + storage.schemaBytes, id: "account.legend.data")
                    legend(StorageBar.colors[2], "account_legend_unsent", storage.unsentBytes, id: "account.legend.unsent")
                    if storage.collections.contains(where: { $0.totalBytes > 0 }) {
                        Text("account_collections_title").font(FieldFont.rowTitle)
                    }
                    ForEach(storage.collections.filter { $0.totalBytes > 0 }) { c in
                        HStack {
                            Text(verbatim: c.title).font(FieldFont.secondary)
                            Spacer()
                            Text(verbatim: StorageModel.formatBytes(c.totalBytes)).font(FieldFont.mono).foregroundStyle(Contour.muted)
                        }
                        Text(verbatim: String(format: String(localized: "account_collection_parts"), StorageModel.formatBytes(c.mapsBytes),
                                              StorageModel.formatBytes(c.dataBytes + c.schemaBytes), StorageModel.formatBytes(c.unsentBytes)))
                            .font(FieldFont.caption).foregroundStyle(Contour.muted)
                        if c.sharedMapsBytes > 0 {
                            Text(String(format: String(localized: "account_collection_shared"), StorageModel.formatBytes(c.sharedMapsBytes)))
                                .font(FieldFont.caption).foregroundStyle(Contour.muted)
                        }
                    }
                    if storage.sharedMapsBytes > 0 {
                        Text(String(format: String(localized: "account_maps_shared"), StorageModel.formatBytes(storage.sharedMapsBytes)))
                            .font(FieldFont.caption).foregroundStyle(Contour.muted)
                    }
                    if storage.sharedOverlapBytes > 0 {
                        Text("account_collections_overlap").font(FieldFont.caption).foregroundStyle(Contour.muted)
                    }
                    if !storage.sharedMaps.isEmpty {
                        Text("account_shared_title").font(FieldFont.rowTitle)
                        ForEach(storage.sharedMaps) { m in
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(verbatim: StorageModel.formatBytes(m.bytes)).font(FieldFont.secondary)
                                    Text(verbatim: String(format: String(localized: "account_shared_used_by"), m.collectionTitles.joined(separator: ", ")))
                                        .font(FieldFont.caption).foregroundStyle(Contour.muted)
                                }
                                Spacer()
                                Button("account_shared_remove", role: .destructive) { sharedToRemove = m }
                                    .buttonStyle(.bordered).accessibilityIdentifier("account.shared.remove")
                            }
                        }
                    }
                    if storage.otherBytes > 0 {
                        legend(StorageBar.colors[3], "account_legend_other", storage.otherBytes, id: "account.legend.other")
                    }
                    Text("account_storage_note").font(FieldFont.caption).foregroundStyle(Contour.muted)
                    if let left = storage.leftover, left.count > 0 {
                        Text(String(format: String(localized: "account_leftover_files"), left.count, StorageModel.formatBytes(left.bytes)))
                            .font(FieldFont.caption).foregroundStyle(Contour.muted).accessibilityIdentifier("account.leftover")
                    }
                } else {
                    Text("account_storage_empty").font(FieldFont.secondary).foregroundStyle(Contour.muted)
                }
            }
            if !savedNetworks.isEmpty {
                Section("account_networks_title") {
                    Text("account_networks_hint").font(FieldFont.caption).foregroundStyle(Contour.muted)
                    ForEach(savedNetworks) { n in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(verbatim: n.title).font(FieldFont.secondary)
                                Text(verbatim: StorageModel.formatBytes(n.bytes)).font(FieldFont.caption).foregroundStyle(Contour.muted)
                            }
                            Spacer()
                            Button("account_shared_remove", role: .destructive) { networkToRemove = n }
                                .buttonStyle(.bordered).disabled(model.anyDownloadRunning).accessibilityIdentifier("account.network.remove")
                        }
                    }
                }
                .accessibilityIdentifier("account.networks")
            }
            Section {
                Text("account_diagnostics_hint").font(FieldFont.caption).foregroundStyle(Contour.muted)
                Button(action: shareDiagnostics) { Text("account_diagnostics").frame(maxWidth: .infinity) }
                    .buttonStyle(.bordered)
                    .disabled(diagnosticsState == .working)
                    .accessibilityIdentifier("account.diagnostics")
                switch diagnosticsState {
                case .done:
                    Text("account_diagnostics_made").font(FieldFont.caption).accessibilityIdentifier("account.diagnostics.done")
                case .failed(let why):
                    Text(verbatim: String(format: String(localized: "account_diagnostics_failed"), why)).font(FieldFont.caption).foregroundStyle(Contour.danger)
                default: EmptyView()
                }
            } header: {
                Text("account_diagnostics_title")
            }
            GpsDiagnosticsSection(location: model.location)
            // Developer checks: not shown in a release build.
            #if DEBUG
            Section("Engine") {
                ForEach(Array(engineLines.enumerated()), id: \.offset) { _, line in
                    Text(line).font(FieldFont.mono)
                }
                Button(action: runBasemapCheck) { Text(verbatim: "Check offline basemap") }
                    .disabled(basemapChecking)
                    .accessibilityIdentifier("account.check_basemap")
                if let basemapCheck {
                    Text(verbatim: basemapCheck).font(FieldFont.mono)
                }
                Button(action: runHostedCheck) { Text(verbatim: "Check hosted basemap") }
                    .disabled(hostedChecking)
                    .accessibilityIdentifier("account.check_hosted_basemap")
                ForEach(Array(hostedCheck.enumerated()), id: \.offset) { _, line in
                    Text(verbatim: line).font(FieldFont.mono)
                }
            }
            #endif
        }
        .confirmationDialog("account_network_remove_title", isPresented: Binding(get: { networkToRemove != nil }, set: { if !$0 { networkToRemove = nil } }),
                            titleVisibility: .visible) {
            Button("account_shared_remove", role: .destructive) {
                if let n = networkToRemove {
                    networkToRemove = nil
                    Task {
                        await model.removeSavedNetwork(n.id)
                        savedNetworks = await model.savedNetworks()
                    }
                }
            }
            Button("dialog_cancel", role: .cancel) { networkToRemove = nil }
        } message: {
            if let n = networkToRemove {
                Text(verbatim: String(format: String(localized: "account_network_remove_body"), n.title, StorageModel.formatBytes(n.bytes)))
            }
        }
        .confirmationDialog("account_shared_remove_title", isPresented: Binding(get: { sharedToRemove != nil }, set: { if !$0 { sharedToRemove = nil } }),
                            titleVisibility: .visible) {
            Button("account_shared_remove", role: .destructive) {
                if let m = sharedToRemove {
                    sharedToRemove = nil
                    Task {
                        await model.removeSharedMap(path: m.path)
                        storage = await model.storageReport()
                    }
                }
            }
            Button("dialog_cancel", role: .cancel) { sharedToRemove = nil }
        } message: {
            if let m = sharedToRemove {
                Text(verbatim: m.heldElsewhere
                     ? String(format: String(localized: "account_shared_remove_body_kept"), m.collectionTitles.joined(separator: ", "))
                     : String(format: String(localized: "account_shared_remove_body"), m.collectionTitles.joined(separator: ", "), StorageModel.formatBytes(m.bytes)))
            }
        }
        .task { for await total in await model.unsentTotalStream() { unsentEdits = total } }
        .task {
            // Edits left unfinished on a record are unsent work too and count with the drafts.
            guard let scope = await model.accountScope() else { return }
            for await n in model.database.observeEditDraftCount(prefix: EditDraft.prefix(scope: scope)) { unfinishedEdits = n }
        }
        .task { for await counts in await model.draftCountsStream() { unfinishedDrafts = counts.values.reduce(0, +) } }
        .confirmationDialog("signout_title", isPresented: $confirmSignOut, titleVisibility: .visible) {
            Button("account_sign_out", role: .destructive) {
                Task {
                    await model.signOut()
                    router.popToRoot()
                }
            }
            Button("dialog_cancel", role: .cancel) {}
        } message: {
            Text(verbatim: SignOutCopy.body(unsent: unsentEdits, drafts: unfinishedDrafts + unfinishedEdits))
        }
        .confirmationDialog("signout_title", isPresented: Binding(get: { switchTarget != nil }, set: { if !$0 { switchTarget = nil } }), titleVisibility: .visible) {
            Button("account_sign_out", role: .destructive) {
                if let target = switchTarget {
                    switchTarget = nil
                    Task {
                        router.popToRoot()
                        await model.switchPortal(to: target)
                    }
                }
            }
            Button("dialog_cancel", role: .cancel) { switchTarget = nil }
        } message: {
            Text(verbatim: SignOutCopy.body(unsent: unsentEdits, drafts: unfinishedDrafts + unfinishedEdits))
        }
        .sheet(isPresented: Binding(get: { !diagnosticsFiles.isEmpty }, set: { if !$0 { diagnosticsFiles = [] } })) {
            ShareSheet(items: diagnosticsFiles)
        }
        .scrollContentBackground(.hidden)
        .background(Contour.surface0)
        .fieldScreen(title: String(localized: "screen_account"))
        .task {
            if let v = settings.gpsRequiredM { gpsText = Self.format(v) }
            storage = await model.storageReport()
            storageLoaded = true
            savedNetworks = await model.savedNetworks()
            engineLines = await Task.detached { Self.loadEngineLines() }.value
        }
    }

    /// A coloured dot, what it stands for and its size, under the storage bar.
    private func legend(_ color: Color, _ label: LocalizedStringKey, _ bytes: Int64, id: String) -> some View {
        HStack(spacing: Spacing.s8) {
            Circle().fill(color).frame(width: 10, height: 10).accessibilityHidden(true)
            Text(label).font(FieldFont.secondary)
            Spacer()
            Text(verbatim: StorageModel.formatBytes(bytes)).font(FieldFont.mono).foregroundStyle(Contour.muted)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(id)
    }

    /// Makes the diagnostics file and hands it to the share sheet.
    private func shareDiagnostics() {
        diagnosticsState = .working
        Task {
            do {
                let report = await storageOrLoad()
                let text = await model.diagnosticsText(storage: report, online: net.online)
                let dir = FileManager.default.temporaryDirectory.appendingPathComponent("gratisgis-diagnostics", isDirectory: true)
                diagnosticsFiles = [try Diagnostics.write(dir: dir, text: text, now: Date())]
                diagnosticsState = .done
            } catch {
                diagnosticsState = .failed(error.localizedDescription)
            }
        }
    }

    private func storageOrLoad() async -> StorageReport {
        if let storage { return storage }
        return await model.storageReport() ?? StorageReport(collections: [], otherBytes: 0)
    }

    private func labelWithHint(_ title: LocalizedStringKey, _ hint: LocalizedStringKey) -> some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Text(title).font(FieldFont.rowTitle)
            Text(hint).font(FieldFont.caption).foregroundStyle(Contour.muted)
        }
    }

    private func runBasemapCheck() {
        basemapChecking = true
        basemapCheck = "Drawing the test archive..."
        Task {
            switch await OfflineBasemapCheck.run() {
            case .drawn: basemapCheck = "Offline basemap drawn: OK"
            case .failed(let why): basemapCheck = "Offline basemap FAILED: \(why)"
            }
            basemapChecking = false
        }
    }

    private func runHostedCheck() {
        hostedChecking = true
        hostedCheck = ["Checking..."]
        Task {
            hostedCheck = await HostedBasemapCheck.run(model: model)
            hostedChecking = false
        }
    }

    private func commitGps() {
        gpsInvalid = !settings.applyGps(gpsText)
    }

    private static func sendLabel(_ choice: Int) -> String {
        switch choice {
        case SendPolicy.immediate: return String(localized: "account_send_now")
        case SendPolicy.manual: return String(localized: "account_send_manual")
        default: return String(format: String(localized: "account_send_every"), choice)
        }
    }

    private static func format(_ v: Double) -> String {
        v == v.rounded() ? String(Int(v)) : String(v)
    }

    nonisolated private static func loadEngineLines() -> [String] {
        do {
            let e = try FieldEngine.load()
            return ["engine version: \(e.info.engineVersion)", "bundle: \(e.info.bytes) bytes",
                    "sha256: \(e.info.sha256.prefix(16))...", "functions: \(e.info.functions.count)"]
        } catch {
            return ["\(error)"]
        }
    }
}

/// The storage bar: maps, data, unsent work, other accounts, as shares of the total.
struct StorageBar: View {
    let shares: [Double]
    static let colors: [Color] = [Contour.info, Contour.success, Contour.warn, Contour.muted]
    private var colors: [Color] { Self.colors }

    var body: some View {
        GeometryReader { geo in
            HStack(spacing: 0) {
                ForEach(Array(shares.enumerated()), id: \.offset) { i, share in
                    Rectangle().fill(colors[i % colors.count]).frame(width: geo.size.width * CGFloat(max(0, share)))
                }
                Spacer(minLength: 0)
            }
        }
        .frame(height: 8)
        .background(Contour.surface2)
        .clipShape(Capsule())
        .accessibilityHidden(true)
    }
}

/// What the receiver says now, as plain diagnostics lines (not translated: for the person checking a phone).
private struct GpsDiagnosticsSection: View {
    @ObservedObject var location: LocationService
    @State private var hold: LocationHold?

    var body: some View {
        Section("GPS") {
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                Text(verbatim: line).font(FieldFont.mono)
            }
            if location.permission == .notDetermined {
                Button(action: { location.requestPermission() }) { Text("capture_gps_no_permission") }
            } else if location.permission == .denied || location.permission == .approximateOnly {
                Button(action: openSettings) { Text("capture_settings_open") }
            }
        }
        .onAppear { hold = location.requestFastUpdates() }
        .onDisappear {
            hold?.release()
            hold = nil
        }
    }

    private var lines: [String] {
        var out = ["permission: \(location.permission)"]
        guard let fix = location.fix else { return out + ["fix: none yet"] }
        out.append("accuracy: \(fix.accuracyM.map { String(format: "%.1f", $0) } ?? "unknown") m")
        out.append(String(format: "position: %.6f, %.6f", fix.lat, fix.lon))
        out.append("age: \(fix.ageMs(GpsFix.nowElapsedMs()) / 1000) s")
        return out
    }

    private func openSettings() {
        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
    }
}
