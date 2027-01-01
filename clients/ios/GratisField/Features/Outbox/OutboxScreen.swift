// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI
import UIKit

/// What this phone has captured and not yet sent: each record with its state, why it has not gone, and what can be
/// done about it. Reached from the tray in the collections bar.
struct OutboxScreen: View {
    @StateObject var model: OutboxViewModel
    @EnvironmentObject private var app: AppModel
    @StateObject private var net = ConnectivityMonitor()
    @State private var askRescue = false
    @State private var versionOpen = 0
    /// Opened from a collection's page: its records and photos are listed first.
    var focusCollectionId: String?

    init(model: OutboxViewModel, focusCollectionId: String? = nil) {
        _model = StateObject(wrappedValue: model)
        self.focusCollectionId = focusCollectionId
    }

    /// Stable: this collection's items first, the rest in their own order.
    /// The rows come grouped by status. Within each group this collection's go first, so another collection's failed
    /// record never ends up below this one's waiting ones.
    private func focusedByStatus(_ rows: [OutboxRow]) -> [OutboxRow] {
        guard focusCollectionId != nil else { return rows }
        var out: [OutboxRow] = []
        var run: [OutboxRow] = []
        for row in rows {
            if let last = run.last, last.status != row.status { out += focused(run, { $0.collectionId }); run = [] }
            run.append(row)
        }
        return out + focused(run, { $0.collectionId })
    }

    private func focused<T>(_ items: [T], _ collection: (T) -> String) -> [T] {
        guard let focusCollectionId else { return items }
        return items.filter { collection($0) == focusCollectionId } + items.filter { collection($0) != focusCollectionId }
    }

    var body: some View {
        VStack(spacing: 0) {
            if model.rows.isEmpty && model.refusedPhotos.isEmpty {
                VStack(spacing: Spacing.s8) {
                    // Records are sent and only photos remain: say so, not "nothing waiting".
                    Text(verbatim: summarySentence).font(FieldFont.body).foregroundStyle(Contour.ink).accessibilityIdentifier("outbox.summary")
                    Text(model.photosWaiting > 0 ? "outbox_photos_sent_title" : "outbox_empty_title").font(FieldFont.rowTitle)
                    Text(model.photosWaiting > 0 ? "outbox_photos_sent_body" : "outbox_empty_body").font(FieldFont.secondary).foregroundStyle(Contour.muted).multilineTextAlignment(.center)
                }
                .padding(Spacing.gutter)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .overlay(alignment: .bottom) { if model.offerRescue { rescueLink.padding(Spacing.gutter) } }
            } else {
                header
                if let focusCollectionId, model.rows.contains(where: { $0.collectionId != focusCollectionId }) || model.refusedPhotos.contains(where: { $0.collectionId != focusCollectionId }) {
                    Text("outbox_focus_note").font(FieldFont.secondary).foregroundStyle(Contour.muted)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s4)
                        .accessibilityIdentifier("outbox.focus_note")
                }
                List {
                    ForEach(focusedByStatus(model.rows)) { row in rowView(row).listRowBackground(Contour.surface1) }
                    if !model.refusedPhotos.isEmpty {
                        Section(String(localized: "outbox_photos_refused")) {
                            ForEach(focused(model.refusedPhotos, { $0.collectionId }), id: \.id) { photo in photoView(photo).listRowBackground(Contour.surface1) }
                        }
                    }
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
        .alert(String(localized: "outbox_rescue"), isPresented: $askRescue) {
            Button(String(localized: "outbox_rescue_save")) { Task { await model.saveRescue() } }
            Button(String(localized: "outbox_rescue_cancel"), role: .cancel) {}
        } message: { Text("outbox_rescue_note") }
        .alert(String(localized: "outbox_send_without"), isPresented: Binding(get: { model.askSendWithout != nil }, set: { if !$0 { model.askSendWithout = nil } }), presenting: model.askSendWithout) { ask in
            Button(String(localized: "outbox_send_without_go")) { Task { await model.sendWithoutMissing(ask.row) } }
            Button(String(localized: "outbox_rescue_cancel"), role: .cancel) {}
        } message: { ask in Text(String(format: String(localized: "outbox_send_without_note"), ask.questions.joined(separator: ", "))) }
        .sheet(item: Binding(get: { model.reapply }, set: { if $0 == nil { model.dismissReapply() } })) { prompt in
            ReapplySheet(prompt: prompt, message: reapplyMessage(prompt.plan), versions: versions(prompt.row),
                         confirm: { Task { await model.confirmReapply() } }, cancel: { model.dismissReapply() })
                .presentationDetents([.medium, .large])
        }
        .sheet(isPresented: Binding(get: { !model.rescueFiles.isEmpty }, set: { if !$0 { model.rescueFiles = [] } })) {
            ShareSheet(items: model.rescueFiles)
        }
    }

    /// The one quiet way out when sending will not work: a small link that asks first, then saves what is unsent to a file.
    private var rescueLink: some View {
        Button(String(localized: "outbox_rescue_link")) { askRescue = true }
            .font(FieldFont.secondary)
            .disabled(model.busy)
            .accessibilityIdentifier("outbox.rescue")
    }

    /// One sentence that answers "is it all sent?": records and photos still on this phone.
    private var summarySentence: String {
        let records = model.rows.count
        let photos = model.photosOnDevice
        if records == 0 && photos == 0 { return String(localized: "outbox_summary_clear") }
        let recordsText = records > 0 ? String.localizedStringWithFormat(NSLocalizedString("outbox_n_records", comment: ""), records) : nil
        let photosText = photos > 0 ? String.localizedStringWithFormat(NSLocalizedString("outbox_n_photos", comment: ""), photos) : nil
        let list: String
        if let recordsText, let photosText {
            list = String(format: String(localized: "outbox_summary_and"), recordsText, photosText)
        } else {
            list = recordsText ?? photosText ?? ""
        }
        return String(format: String(localized: "outbox_summary"), list)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: Spacing.s8) {
            Text(verbatim: summarySentence).font(FieldFont.body).foregroundStyle(Contour.ink)
                .accessibilityIdentifier("outbox.summary")
            counts
            // Work the person left under an earlier address stays where it is; this says so, quietly, with a way to send it here.
            if let waiting = app.addressWaiting {
                HStack(alignment: .firstTextBaseline) {
                    Text(verbatim: String(format: String(localized: "outbox_filed_elsewhere"), waiting.items,
                                          URL(string: waiting.from)?.host ?? waiting.from))
                        .font(FieldFont.secondary).foregroundStyle(Contour.muted)
                        .accessibilityIdentifier("outbox.filed_elsewhere")
                    Spacer()
                    Button("outbox_filed_elsewhere_review") { Task { await app.lookForMovedWork(includeKept: true) } }
                        .font(FieldFont.secondary).foregroundStyle(Contour.accent)
                        .accessibilityIdentifier("outbox.filed_elsewhere_review")
                }
            }
            // A record edited at the earlier address and again at this one keeps both unfinished edits; the person decides which to open.
            if let other = app.addressOtherVersion {
                HStack(alignment: .firstTextBaseline) {
                    Text(verbatim: String(format: String(localized: "outbox_other_version"), other.records,
                                          URL(string: other.from)?.host ?? other.from))
                        .font(FieldFont.secondary).foregroundStyle(Contour.muted)
                        .accessibilityIdentifier("outbox.other_version")
                    Spacer()
                    Button("outbox_other_version_switch") { Task { versionOpen = await app.switchToOtherVersion() } }
                        .font(FieldFont.secondary).foregroundStyle(Contour.accent)
                        .accessibilityIdentifier("outbox.other_version_switch")
                }
                if versionOpen > 0 {
                    Text("outbox_other_version_open").font(FieldFont.secondary).foregroundStyle(Contour.danger)
                        .accessibilityIdentifier("outbox.other_version_open")
                }
            }
        }
        .task { await app.refreshAddressWaiting() }
        .padding(.horizontal, Spacing.s12).padding(.top, Spacing.s12)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var counts: some View {
        HStack(spacing: Spacing.s16) {
            count("outbox_count_waiting", model.waiting)
            count("outbox_count_sending", model.sending)
            count("outbox_needs_you", model.needsYou)
            Spacer()
            if model.offerRescue { rescueLink }
        }
        .padding(.vertical, Spacing.s4)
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
            Text(row.conflict ? "outbox_status_conflict" : statusKey(row.status)).font(FieldFont.secondary).foregroundStyle(tint(row.status))
            if row.waitsForParent && row.status != .sending {
                Text("outbox_waiting_for_parent").font(FieldFont.secondary).foregroundStyle(Contour.muted)
            }
            if let reason = row.reason, row.status == .failed || row.status == .needsYou || row.status == .waiting {
                Text(verbatim: reason.text).font(FieldFont.secondary).foregroundStyle(Contour.muted)
            }
            if row.conflict { versions(row) }
            if row.status == .failed || row.status == .needsYou {
                HStack(spacing: Spacing.s12) {
                    if row.canReapply {
                        Button(String(localized: "outbox_reapply")) { Task { await model.prepareReapply(row) } }
                            .buttonStyle(.borderedProminent).disabled(model.busy)
                            .accessibilityIdentifier("outbox.reapply.\(row.id)")
                    }
                    if row.canRetry { Button(String(localized: "outbox_retry")) { Task { await model.retry(row) } }.buttonStyle(.bordered) }
                    if row.missingFile {
                        Button(String(localized: "outbox_send_without")) { Task { await model.askSendWithoutMissing(row) } }
                            .buttonStyle(.bordered).disabled(model.busy)
                            .accessibilityIdentifier("outbox.sendWithout.\(row.id)")
                    }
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

    /// Both sides of a conflict: what this phone queued, and what the server holds now.
    private func versions(_ row: OutboxRow) -> some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            versionBlock(String(localized: "outbox_your_edit"), row.queued, note: nil)
            switch row.server {
            case .deleted?: versionBlock(String(localized: "outbox_on_server"), [], note: String(localized: "outbox_deleted_on_server"))
            case .values(let values)?: versionBlock(String(localized: "outbox_on_server"), values, note: nil)
            case nil: EmptyView()
            }
        }
        .accessibilityIdentifier("outbox.versions.\(row.id)")
    }

    private func versionBlock(_ title: String, _ values: [ValueLine], note: String?) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(verbatim: title).font(FieldFont.secondary.weight(.medium)).foregroundStyle(Contour.muted)
            if let note { Text(verbatim: note).font(FieldFont.caption).foregroundStyle(Contour.ink) }
            ForEach(Array(values.enumerated()), id: \.offset) { _, line in
                Text(verbatim: String(format: String(localized: "outbox_value_line"), line.key, line.value))
                    .font(FieldFont.caption).foregroundStyle(Contour.ink)
            }
        }
    }

    private func reapplyMessage(_ plan: ConflictReapplyPlan) -> LocalizedStringKey {
        switch plan {
        case .patch: return "outbox_reapply_patch"
        case .delete: return "outbox_reapply_delete"
        case .post: return "outbox_reapply_post"
        case .noop, .unavailable: return "outbox_reapply_noop"
        }
    }

    private func photoView(_ photo: BlobRecord) -> some View {
        VStack(alignment: .leading, spacing: Spacing.s8) {
            Text(verbatim: photo.fileName).font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
            let stranded = OutboxViewModel.isStranded(photo)
            if stranded {
                // Which question and record it was taken for, as far as the phone knows them.
                let question = String((photo.fieldKey ?? "").split(separator: ".").last ?? "")
                Text(verbatim: String(format: String(localized: "outbox_photo_unplaced"), question, photo.layerKey, String(photo.globalId.prefix(8))))
                    .font(FieldFont.secondary).foregroundStyle(Contour.muted)
            } else if let reason = OutboxReason(json: photo.failureJson) {
                Text(verbatim: reason.text).font(FieldFont.secondary).foregroundStyle(Contour.muted)
            }
            HStack(spacing: Spacing.s12) {
                // A stranded file cannot be sent again: it has no place left to go.
                if stranded {
                    Button(String(localized: "outbox_keep_copy")) { Task { await model.keepCopy(photo) } }.buttonStyle(.bordered)
                } else {
                    Button(String(localized: "outbox_retry")) { Task { await model.retryPhoto(photo) } }.buttonStyle(.bordered)
                }
                Button(model.armedPhoto == photo.id ? String(localized: "outbox_discard_confirm") : String(localized: "outbox_discard"),
                       role: .destructive) { Task { await model.discardPhotoTapped(photo) } }
                    .buttonStyle(.borderless)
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
        case .reapplied: return String(localized: "outbox_notice_reapplied")
        case .stillInConflict: return String(localized: "outbox_notice_still_conflict")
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

/// "Re-apply this edit?" with both versions beside it, and the plain sentence for what Re-apply will write.
private struct ReapplySheet<Versions: View>: View {
    let prompt: ReapplyPrompt
    let message: LocalizedStringKey
    let versions: Versions
    let confirm: () -> Void
    let cancel: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s12) {
            Text("outbox_reapply_title").font(FieldFont.headline).foregroundStyle(Contour.ink)
            Text(message).font(FieldFont.body).foregroundStyle(Contour.ink)
            ScrollView { versions.frame(maxWidth: .infinity, alignment: .leading) }
            HStack(spacing: Spacing.s12) {
                Button(String(localized: "outbox_reapply_cancel"), action: cancel).buttonStyle(.bordered)
                    .accessibilityIdentifier("outbox.reapply.cancel")
                Button(String(localized: "outbox_reapply_confirm"), action: confirm).buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("outbox.reapply.confirm")
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
        }
        .padding(Spacing.gutter)
        .background(Contour.surface0)
        .accessibilityIdentifier("outbox.reapply.dialog")
    }
}

/// The system share sheet: the only way a saved copy leaves the phone (no cloud picker, no schedule).
struct ShareSheet: UIViewControllerRepresentable {
    let items: [URL]
    func makeUIViewController(context: Context) -> UIActivityViewController { UIActivityViewController(activityItems: items, applicationActivities: nil) }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
