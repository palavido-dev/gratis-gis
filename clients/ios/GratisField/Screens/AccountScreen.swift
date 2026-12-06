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
    @State private var gpsText = ""
    @State private var gpsInvalid = false
    @State private var engineLines: [String] = []
    @State private var basemapCheck: String?
    @State private var basemapChecking = false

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
                    Text("\(portal.name) (v\(portal.version))").font(FieldFont.secondary).foregroundStyle(Contour.muted)
                }
                Button("account_sign_out", role: .destructive) { confirmSignOut = true }
                    .accessibilityIdentifier("account.sign_out")
            }
            Section("account_prefs_title") {
                Picker("account_theme", selection: $settings.theme) {
                    ForEach(AppSettings.Theme.allCases) { Text($0.titleKey).tag($0) }
                }
                Toggle(isOn: $settings.leftHanded) { labelWithHint("account_left_handed", "account_left_handed_hint") }
                Toggle(isOn: $settings.keepScreenOn) { labelWithHint("account_keep_awake", "account_keep_awake_hint") }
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
            }
        }
        .confirmationDialog("signout_title", isPresented: $confirmSignOut, titleVisibility: .visible) {
            Button("account_sign_out", role: .destructive) {
                Task {
                    await model.signOut()
                    router.popToRoot()
                }
            }
            Button("dialog_cancel", role: .cancel) {}
        } message: {
            Text("signout_body")
        }
        .scrollContentBackground(.hidden)
        .background(Contour.surface0)
        .navigationTitle("screen_account")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            if let v = settings.gpsRequiredM { gpsText = Self.format(v) }
            engineLines = await Task.detached { Self.loadEngineLines() }.value
        }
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

    private func commitGps() {
        gpsInvalid = !settings.applyGps(gpsText)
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
