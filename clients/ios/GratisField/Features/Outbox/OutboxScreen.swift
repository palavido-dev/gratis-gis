// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI
import UIKit

/// What this phone has captured and not yet sent: each record with its state, why it has not gone, and what can be
/// done about it. Reached from the tray in the collections bar.
struct OutboxScreen: View {
    @StateObject var model: OutboxViewModel
    @EnvironmentObject private var app: AppModel
    @StateObject private var net = ConnectivityMonitor()

    init(model: OutboxViewModel) { _model = StateObject(wrappedValue: model) }

    var body: some View {
        VStack(spacing: 0) {
            if model.rows.isEmpty {
                VStack(spacing: Spacing.s8) {
                    Text("outbox_empty_title").font(FieldFont.rowTitle)
                    Text("outbox_empty_body").font(FieldFont.secondary).foregroundStyle(Contour.muted).multilineTextAlignment(.center)
                }
                .padding(Spacing.gutter)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .overlay(alignment: .bottom) { if model.offerRescue { rescueOffer.padding(Spacing.gutter) } }
            } else {
                header
                List {
                    ForEach(model.rows) { row in rowView(row).listRowBackground(Contour.surface1) }
                    // Last in the list, not in the footer: a taller footer would push the rows up and off the screen.
                    if model.offerRescue { rescueOffer.listRowBackground(Contour.surface1) }
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .background(Contour.surface0)
            }
            footer
        }
        .readableWidth()
        .background(Contour.surface0)
        .fieldScreen(title: String(localized: "screen_outbox"))
        .task { await model.load() }
        .onChange(of: app.syncGeneration) { _ in Task { await model.load() } }
        .sheet(isPresented: Binding(get: { !model.rescueFiles.isEmpty }, set: { if !$0 { model.rescueFiles = [] } })) {
            ShareSheet(items: model.rescueFiles)
        }
    }

    /// The one quiet way out when sending will not work: save what is unsent to a file and share it.
    private var rescueOffer: some View {
        VStack(spacing: Spacing.s8) {
            Button(String(localized: "outbox_rescue")) { Task { await model.saveRescue() } }
                .disabled(model.busy)
                .accessibilityIdentifier("outbox.rescue")
            Text("outbox_rescue_note").font(FieldFont.secondary).foregroundStyle(Contour.muted).multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
    }

    private var header: some View {
        HStack(spacing: Spacing.s16) {
            count("outbox_count_waiting", model.waiting)
            count("outbox_count_sending", model.sending)
            count("outbox_needs_you", model.needsYou)
            Spacer()
        }
        .padding(Spacing.s12)
    }

    private func count(_ key: LocalizedStringKey, _ n: Int) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(verbatim: String(n)).font(FieldFont.rowTitle)
            Text(key).font(FieldFont.secondary).foregroundStyle(Contour.muted)
        }
    }

    private func rowView(_ row: OutboxRow) -> some View {
        VStack(alignment: .leading, spacing: Spacing.s8) {
            Text(verbatim: row.title.map { String(format: String(localized: "outbox_row_named"), opLabel(row.op), $0) }
                    ?? String(format: String(localized: "outbox_row_title"), opLabel(row.op), row.layerLabel, row.shortId))
                .font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
            Text(statusKey(row.status)).font(FieldFont.secondary).foregroundStyle(tint(row.status))
            if row.waitsForParent && row.status != .sending {
                Text("outbox_waiting_for_parent").font(FieldFont.secondary).foregroundStyle(Contour.muted)
            }
            if let reason = row.reason, row.status == .failed || row.status == .needsYou || row.status == .waiting {
                Text(verbatim: reason.text).font(FieldFont.secondary).foregroundStyle(Contour.muted)
            }
            if row.status == .failed || row.status == .needsYou {
                HStack(spacing: Spacing.s12) {
                    Button(String(localized: "outbox_retry")) { Task { await model.retry(row) } }.buttonStyle(.bordered)
                    if row.status == .needsYou {
                        Button(model.armedDiscard == row.id ? String(localized: "outbox_discard_confirm") : String(localized: "outbox_discard"),
                               role: .destructive) { Task { await model.discardTapped(row) } }
                            .buttonStyle(.borderless)
                    }
                }
            }
        }
        .padding(.vertical, Spacing.s4)
    }

    private var footer: some View {
        VStack(spacing: Spacing.s8) {
            if let why = whyNot { Text(verbatim: why).font(FieldFont.secondary).foregroundStyle(Contour.muted).multilineTextAlignment(.center) }
            if let mode = sendModeNote { Text(verbatim: mode).font(FieldFont.secondary).foregroundStyle(Contour.muted).multilineTextAlignment(.center).accessibilityIdentifier("outbox.send_mode") }
            if let text = noticeText { Text(verbatim: text).font(FieldFont.secondary) }
            Button {
                Task { await model.syncNow() }
            } label: {
                Text(verbatim: model.busy || app.syncing ? String(localized: "outbox_syncing")
                     : model.waiting > 0 ? String(format: String(localized: "outbox_sync_now_count"), model.waiting) : String(localized: "outbox_sync_now"))
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .disabled(model.busy || app.syncing || model.waiting == 0 || !net.online)
        }
        .padding(Spacing.s16)
    }

    /// Says so when records are not sent right away, so a waiting record is never a mystery.
    private var sendModeNote: String? {
        let minutes = SendPolicy.clean(app.sendMinutes)
        if minutes == SendPolicy.manual { return String(localized: "outbox_mode_manual") }
        if minutes > 0 { return String(format: String(localized: "outbox_mode_every"), minutes) }
        return nil
    }

    /// Why Sync now is off, in words, never just grey.
    private var whyNot: String? {
        if model.busy || app.syncing { return nil }
        if model.waiting == 0 { return model.needsYou > 0 ? String(localized: "outbox_why_needs_you") : nil }
        return net.online ? nil : String(localized: "outbox_why_offline")
    }

    private var noticeText: String? {
        switch model.notice {
        case .signedOut: return String(localized: "outbox_notice_signed_out")
        case .synced(let sent, let remaining, let needsYou):
            return String(format: String(localized: "outbox_notice_synced"), sent, remaining, needsYou)
        case .problem(let text): return String(format: String(localized: "outbox_notice_problem"), text)
        case nil: return nil
        }
    }

    private func opLabel(_ op: String) -> String {
        switch op {
        case "update": return String(localized: "outbox_op_update")
        case "delete": return String(localized: "outbox_op_delete")
        default: return String(localized: "outbox_op_insert")
        }
    }

    private func statusKey(_ s: OutboxStatus) -> LocalizedStringKey {
        switch s {
        case .waiting: return "outbox_status_waiting"
        case .sending: return "outbox_status_sending"
        case .failed, .needsYou: return "outbox_status_failed"
        }
    }

    private func tint(_ s: OutboxStatus) -> Color {
        switch s {
        case .waiting, .sending: return Contour.muted
        case .failed, .needsYou: return Contour.danger
        }
    }
}

/// The system share sheet: the only way a saved copy leaves the phone (no cloud picker, no schedule).
struct ShareSheet: UIViewControllerRepresentable {
    let items: [URL]
    func makeUIViewController(context: Context) -> UIActivityViewController { UIActivityViewController(activityItems: items, applicationActivities: nil) }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
