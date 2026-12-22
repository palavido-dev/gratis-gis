// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// "Download this area": the records and the map for what the map shows, in one step (Android `DownloadAreaSheet`).
/// The box is the part of the map above the sheet, so moving or zooming the map changes it. The person picks the
/// detail and any imagery the owner allows, sees one total, and presses Download.
struct PhoneAreaSheet: View {
    @ObservedObject var model: PhoneAreaViewModel
    /// The part of the map above the sheet, as `[west, south, east, north]`, or nil before the map has reported one.
    let box: [Double]?
    let online: Bool
    let onClose: () -> Void

    private var plan: OfflineDownloadPlan { model.plan }

    /// What the person typed; nil leaves the dated default.
    @State private var typedName: String?
    /// True once a download was started from this opening of the sheet; only then does the button turn into Close.
    @State private var startedHere = false

    private var defaultName: String {
        String(format: String(localized: "dl_area_name_dated"), Date().formatted(date: .abbreviated, time: .shortened))
    }

    private var areaName: String {
        let name = (typedName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return name.isEmpty ? defaultName : String(name.prefix(120))
    }

    private var freeBytes: Int64? { OfflineAreasScreen.freeSpace() }

    private var short: Bool {
        guard let free = freeBytes else { return false }
        return free < plan.estimatedBytes * 3 / 2
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Spacing.s12) {
                HStack {
                    Text("dl_title").font(FieldFont.title).foregroundStyle(Contour.ink)
                    Spacer()
                    Button(action: onClose) { Text("dl_close").font(FieldFont.rowTitle).foregroundStyle(Contour.accent) }
                        .accessibilityIdentifier("dlarea.close")
                }
                Text("dl_intro").font(FieldFont.secondary).foregroundStyle(Contour.muted)
                choices
                if model.running || model.done || model.failure != nil || model.otherFailure != nil { progress }
                // Once the download has finished the button is a Close button, so it never reads as "download again".
                Button { if finished { onClose() } else { startedHere = true; Task { await model.start(name: areaName) } } } label: {
                    Text(model.running ? "dl_button_busy" : finished ? "dl_close" : "dl_button")
                }
                .buttonStyle(PrimaryButtonStyle())
                .disabled(!finished && !canStart)
                .accessibilityIdentifier("dlarea.download")
                Text("dl_continues").font(FieldFont.caption).foregroundStyle(Contour.muted)
            }
            .padding(.horizontal, Spacing.gutter).padding(.top, Spacing.s16).padding(.bottom, Spacing.s16)
        }
        .background(Contour.surface1.ignoresSafeArea())
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("dlarea.sheet")
        .onAppear { model.boxChanged(box); Task { await model.refreshRecordCount() } }
        .onChange(of: box) { model.boxChanged($0) }
    }

    private var finished: Bool { startedHere && model.done }

    private var canStart: Bool {
        guard online, box != nil, case .ok = model.estimate else { return false }
        return !plan.overLimit && !short && !model.running
    }

    @ViewBuilder private var choices: some View {
        if !online {
            note("dl_needs_connection", id: "dlarea.offline")
        } else {
            switch model.estimate {
            case .notAllowed: note("dl_not_allowed_collection", id: "dlarea.not_allowed")
            case .failed(let why):
                note("dl_estimate_failed", id: "dlarea.estimate_failed")
                if let why, !why.isEmpty {
                    Text(verbatim: why).font(FieldFont.caption).foregroundStyle(Contour.muted).accessibilityIdentifier("dlarea.estimate_failed.why")
                }
            case .loading: Text("dl_measuring").font(FieldFont.body).foregroundStyle(Contour.ink)
            case .ok: loaded
            }
        }
    }

    private var loaded: some View {
        VStack(alignment: .leading, spacing: Spacing.s12) {
            Text("dl_name_label").font(FieldFont.label).foregroundStyle(Contour.ink)
            TextField(text: Binding(get: { typedName ?? defaultName }, set: { typedName = String($0.prefix(120)) })) { Text("dl_name_label") }
                .textFieldStyle(.roundedBorder).disabled(model.running)
                .accessibilityIdentifier("dlarea.name")
            Text("dl_detail_title").font(FieldFont.label).foregroundStyle(Contour.ink)
            Picker("dl_detail_title", selection: Binding(get: { plan.detail }, set: { model.setDetail($0) })) {
                Text("dl_detail_standard").tag(DetailChoice.standard)
                Text("dl_detail_close").tag(DetailChoice.closeUp)
            }
            .pickerStyle(.segmented)
            .disabled(model.running)
            .accessibilityIdentifier("dlarea.detail")

            Text("dl_maps_title").font(FieldFont.label).foregroundStyle(Contour.ink)
            if let streets = plan.options.first(where: { $0.basemapId == nil }) {
                mapRow(streets, checked: true, enabled: false, id: "dlarea.map.streets") {}
            }
            ForEach(plan.imagery, id: \.basemapId) { o in
                mapRow(o, checked: o.basemapId.map(plan.imageryIds.contains) == true && o.allowed,
                       enabled: o.allowed && !model.running, id: "dlarea.map.\(o.basemapId ?? "")") {
                    if let id = o.basemapId { model.toggle(id) }
                }
            }

            Text(verbatim: totalText).font(FieldFont.rowTitle)
                .foregroundStyle(plan.overLimit ? Contour.danger : Contour.ink)
                .accessibilityIdentifier("dlarea.total")
            if let box {
                switch StreetsCoverage.of(box, model.coverage) {
                case .outside: note("dl_coverage_none", id: "dlarea.coverage_none")
                case .partly: note("dl_coverage_partly", id: "dlarea.coverage_partly")
                case .full: EmptyView()
                }
            }
            if let reason = plan.overLimitReason {
                Text(LocalizedStringKey(reason == .streets ? "dl_over_streets" : reason == .imagery ? "dl_over_imagery" : "dl_over_close"))
                    .font(FieldFont.secondary).foregroundStyle(Contour.danger).accessibilityIdentifier("dlarea.over")
            } else if plan.largeDownload {
                note("dl_large", id: "dlarea.large")
            }
            if short, let free = freeBytes {
                note(String(format: String(localized: "dl_no_space"), StorageModel.formatBytes(free)), id: "dlarea.no_space", literal: true)
            }
        }
    }

    private var totalText: String {
        var parts: [String] = []
        if let n = plan.recordCount { parts.append(String.localizedStringWithFormat(NSLocalizedString("dl_records", comment: ""), n)) }
        parts += plan.chosenNames
        return String(format: String(localized: "dl_total"), StorageModel.formatBytes(plan.estimatedBytes), parts.joined(separator: ", "))
    }

    private func mapRow(_ o: OfflineEstimateOption, checked: Bool, enabled: Bool, id: String, toggle: @escaping () -> Void) -> some View {
        Button(action: toggle) {
            HStack(spacing: Spacing.s8) {
                Image(systemName: checked ? "checkmark.square.fill" : "square")
                    .font(.system(size: 22)).foregroundStyle(enabled || checked ? Contour.accent : Contour.muted)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: o.name).font(FieldFont.body).foregroundStyle(Contour.ink)
                    if !o.allowed { Text("dl_not_allowed_map").font(FieldFont.caption).foregroundStyle(Contour.muted) }
                    else if o.detailCapped == true, plan.detail == .closeUp {
                        Text("dl_same_detail").font(FieldFont.caption).foregroundStyle(Contour.muted)
                    }
                }
                Spacer()
                if o.allowed { Text(verbatim: StorageModel.formatBytes(o.estimatedBytes)).font(FieldFont.secondary).foregroundStyle(Contour.muted) }
            }
            .frame(minHeight: Spacing.touchTarget).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityIdentifier(id)
    }

    @ViewBuilder private var progress: some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            if model.running {
                Text(verbatim: progressText)
                    .font(FieldFont.body).foregroundStyle(Contour.ink).accessibilityIdentifier("dlarea.job.text")
                if model.phase == .map, let p = model.percent { ProgressView(value: Double(p), total: 100) }
                else if model.phase == .preparing, let p = model.prepPercent { ProgressView(value: Double(p), total: 100) }
                else { ProgressView() }
            } else if let failure = model.failure {
                Text(verbatim: failureText(failure)).font(FieldFont.body).foregroundStyle(Contour.danger)
                    .accessibilityIdentifier("dlarea.job.error")
                if failure.recordsSaved {
                    Text("dl_records_saved").font(FieldFont.body).foregroundStyle(Contour.ink).accessibilityIdentifier("dlarea.job.records_saved")
                }
            } else if let other = model.otherFailure {
                Text(verbatim: String(format: String(localized: "dl_error"), other)).font(FieldFont.body).foregroundStyle(Contour.danger)
                    .accessibilityIdentifier("dlarea.job.error")
            } else if model.done {
                Text("dl_done").font(FieldFont.rowTitle).foregroundStyle(Contour.ink).accessibilityIdentifier("dlarea.job.done")
                if model.mapReused && model.mapsReused < model.mapsTotal {
                    Text(verbatim: String(format: String(localized: "dl_maps_reused_some"), model.mapsReused, model.mapsTotal))
                        .font(FieldFont.body).foregroundStyle(Contour.ink).accessibilityIdentifier("dlarea.job.reused")
                } else if model.mapReused {
                    Text("dl_map_reused").font(FieldFont.body).foregroundStyle(Contour.ink).accessibilityIdentifier("dlarea.job.reused")
                }
                if let why = model.imageryFailure {
                    Text(verbatim: why.isEmpty ? String(localized: "dl_err_map") : String(format: String(localized: "dl_err_map_reason"), why))
                        .font(FieldFont.body).foregroundStyle(Contour.danger).accessibilityIdentifier("dlarea.job.imagery_failed")
                }
                if model.skippedTiles > 0 {
                    Text(verbatim: String.localizedStringWithFormat(NSLocalizedString("dl_skipped_tiles", comment: ""), model.skippedTiles))
                        .font(FieldFont.body).foregroundStyle(Contour.ink).accessibilityIdentifier("dlarea.job.skipped")
                }
            }
        }
    }

    /// "Preparing the map: 42% (about 3 min left)", "Downloading the map: 120 MB of 339 MB", or the plain phase name.
    private var progressText: String {
        switch model.phase {
        case .preparing:
            guard let pct = model.prepPercent else { return String(localized: "dl_preparing") }
            guard let eta = model.prepEtaSeconds else { return String(format: String(localized: "dl_preparing_pct"), pct) }
            return String(format: String(localized: "dl_preparing_pct_eta"), pct, max(1, (eta + 59) / 60))
        case .map:
            guard let b = model.bytes else { return String(localized: "dl_downloading_map") }
            return String(format: String(localized: "dl_downloading_map_of"), StorageModel.formatBytes(b.received), StorageModel.formatBytes(b.total))
        default:
            return String(localized: "dl_downloading_records")
        }
    }

    private func failureText(_ failure: DownloadFailure) -> String {
        switch failure.code {
        case .notConnected: return String(localized: "dl_err_not_connected")
        case .areaGone: return String(localized: "dl_err_gone")
        case .mapNotReady: return String(localized: "dl_err_slow")
        case .mapFailed:
            if let detail = failure.detail, !detail.isEmpty { return String(format: String(localized: "dl_err_map_reason"), detail) }
            return String(localized: "dl_err_map")
        }
    }

    private func note(_ text: String, id: String, literal: Bool = false) -> some View {
        Text(verbatim: literal ? text : String(localized: String.LocalizationValue(text)))
            .font(FieldFont.secondary).foregroundStyle(Contour.warn).accessibilityIdentifier(id)
    }
}
