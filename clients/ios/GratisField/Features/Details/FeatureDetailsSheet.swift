// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// The sheet a tap on a feature opens: a pinned header (title, layer, coordinates, Queued pill, Close), the fields as
/// a label over a large value, and the last-edited line. Android's `FeatureDetailsSheet`, read side. The actions
/// (Edit, Move, Navigate, Delete) come with their own slices.
struct FeatureDetailsSheet: View {
    let details: FeatureDetails
    let onClose: () -> Void
    /// Queue the delete; nil where the sheet cannot (a list that only reads).
    var onDelete: (() -> Void)?
    /// Open the edit form; nil where the sheet cannot.
    var onEdit: (() -> Void)?
    /// Start moving its shape; nil where the sheet cannot.
    var onMove: (() -> Void)?
    /// Start walking to it; nil where the sheet cannot.
    var onNavigate: (() -> Void)?
    /// Frame it on the map above the sheet; nil where the sheet cannot. The sheet stays open.
    var onZoom: (() -> Void)?
    /// Add a record to one of its related tables; nil where the sheet cannot.
    var onAddRelated: ((RelatedLink) -> Void)?
    /// Open one of the related records on its own sheet; nil where the sheet cannot (its rows are then only listed).
    var onOpenRelated: ((RelatedLink, RelatedCardRow) -> Void)?
    /// When this is a related record opened from its parent: the parent's title, and the way back to it.
    var parentTitle: String?
    var onBack: (() -> Void)?
    @State private var fieldsOpen = true
    @State private var confirmDelete = false

    var body: some View {
        VStack(spacing: 0) {
            header
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if details.refused {
                        Text("details_refused").font(FieldFont.rowTitle).foregroundStyle(Contour.danger)
                            .padding(.horizontal, Spacing.s16).padding(.bottom, Spacing.s4)
                            .accessibilityIdentifier("feature.refused")
                        Text("details_refused_note").font(FieldFont.secondary).foregroundStyle(Contour.muted)
                            .padding(.horizontal, Spacing.s16).padding(.bottom, Spacing.s12)
                        if let why = details.queuedFailure {
                            Text(verbatim: why).font(FieldFont.secondary).foregroundStyle(Contour.danger)
                                .padding(.horizontal, Spacing.s16).padding(.bottom, Spacing.s12)
                                .accessibilityIdentifier("feature.queued.failure")
                        }
                    } else if details.queued {
                        if let why = details.queuedFailure {
                            Text(verbatim: why).font(FieldFont.secondary).foregroundStyle(Contour.danger)
                                .padding(.horizontal, Spacing.s16).padding(.bottom, Spacing.s12)
                                .accessibilityIdentifier("feature.queued.failure")
                        } else {
                            Text("details_queued_note").font(FieldFont.secondary).foregroundStyle(Contour.muted)
                                .padding(.horizontal, Spacing.s16).padding(.bottom, Spacing.s12)
                        }
                    }
                    actionRow
                    if let context = details.photoContext { DetailsPhotosView(context: context, given: details.photoService?.service) }
                    section
                    ForEach(details.related) { card in
                        RelatedCardView(card: card, onAdd: onAddRelated.map { add in { add(card.link) } },
                                        onOpen: onOpenRelated.map { open in { row in open(card.link, row) } })
                    }
                    if let line = lastEdited {
                        Text(verbatim: line).font(FieldFont.secondary).foregroundStyle(Contour.muted)
                            .padding(Spacing.s16)
                    }
                    switch details.window {
                    case .closed:
                        Text("details_window_closed").font(FieldFont.secondary).foregroundStyle(Contour.muted)
                            .padding(.horizontal, Spacing.s16).padding(.bottom, Spacing.s8)
                            .accessibilityIdentifier("feature.window.closed")
                    case .open(let millis):
                        Text(verbatim: EditRules.windowLeftText(millis)).font(FieldFont.secondary).foregroundStyle(Contour.muted)
                            .padding(.horizontal, Spacing.s16).padding(.bottom, Spacing.s8)
                            .accessibilityIdentifier("feature.window.left")
                    case .unlimited:
                        EmptyView()
                    }
                    if details.canDelete, onDelete != nil {
                        // Apart from the rest and quiet: it is the one action that cannot be taken back.
                        Button { confirmDelete = true } label: {
                            Text(details.isDraft ? "collection_draft_discard" : "details_delete").font(FieldFont.body).foregroundStyle(Contour.danger)
                                .frame(maxWidth: .infinity, minHeight: Spacing.touchTarget)
                        }
                        .padding(.horizontal, Spacing.s16).padding(.top, Spacing.s24).padding(.bottom, Spacing.s16)
                    }
                }
            }
        }
        .background(Contour.surface1.ignoresSafeArea())
        .alert(deleteTitle, isPresented: $confirmDelete) {
            if !blocked {
                Button(deleteButton, role: .destructive) { onDelete?() }
            }
            Button("dialog_cancel", role: .cancel) {}
        } message: {
            if !details.isDraft { Text(verbatim: deleteMessage) }
        }
    }

    /// One row of equal tiles, icon over label, Edit filled: the same row Android has, so the sheet stays one action tall
    /// however many actions a feature allows.
    @ViewBuilder private var actionRow: some View {
        let edit = details.canEdit ? onEdit : nil
        let move = details.canMove ? onMove : nil
        let navigate = details.canNavigate ? onNavigate : nil
        let zoom = details.canNavigate ? onZoom : nil
        if edit != nil || move != nil || navigate != nil || zoom != nil {
            HStack(spacing: Spacing.s8) {
                if let edit { ActionTile(icon: FieldIcons.pencil, label: "details_edit", primary: true, id: "feature.edit", action: edit) }
                if let move { ActionTile(icon: FieldIcons.move, label: "details_move", id: "feature.move", action: move) }
                if let navigate { ActionTile(icon: FieldIcons.navigation, label: "details_navigate", id: "feature.navigate", action: navigate) }
                if let zoom { ActionTile(icon: FieldIcons.crosshair, label: "inview_zoom", id: "feature.zoom", action: zoom) }
            }
            .padding(.horizontal, Spacing.s16).padding(.bottom, Spacing.s12)
        }
    }

    private var warning: DeleteWarning { details.isDraft ? .plain : details.deleteWarning }
    private var blocked: Bool { if case .blocked = warning { return true } else { return false } }

    private var deleteTitle: LocalizedStringKey {
        if details.isDraft { return "discard_title" }
        return blocked ? "details_delete_blocked_title" : "details_delete_title"
    }

    private var deleteButton: LocalizedStringKey {
        if details.isDraft { return "collection_draft_discard" }
        if case .related = warning { return "details_delete_all" }
        return "details_delete"
    }

    /// The sentence under the title: what goes with the feature, or what stops it going.
    private var deleteMessage: String {
        switch warning {
        case .plain:
            return String(localized: "details_delete_body")
        case .blocked(let label, let count):
            return String(format: String(localized: "details_delete_blocked_body"), label, count)
        case .related(let tables, let unknown):
            var lines = [String(localized: "details_delete_body")]
            if !tables.isEmpty {
                lines.append(String(format: String(localized: "details_delete_related"), tables.map { "\($0.label) (\($0.count))" }.joined(separator: ", ")))
            }
            if unknown { lines.append(String(localized: "details_delete_related_unknown")) }
            return lines.joined(separator: "\n\n")
        }
    }

    private var header: some View {
        VStack(spacing: 0) {
            if let onBack, let parentTitle {
                // The way back to the parent record, always in sight: "< SW-03 Outfall at Mill Creek".
                Button(action: onBack) {
                    HStack(spacing: Spacing.s8) {
                        FieldIcon(FieldIcons.arrowLeft)
                        Text(verbatim: parentTitle).font(FieldFont.label).lineLimit(1)
                        Spacer(minLength: 0)
                    }
                    .foregroundStyle(Contour.accent)
                    .frame(minHeight: Spacing.touchTarget)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.horizontal, Spacing.s16)
                .accessibilityLabel(String(format: String(localized: "details_back_to"), parentTitle))
                .accessibilityIdentifier("feature.details.back")
            }
            HStack(alignment: .top, spacing: Spacing.s8) {
                VStack(alignment: .leading, spacing: Spacing.s4) {
                    Text(verbatim: details.title).font(FieldFont.title).foregroundStyle(Contour.ink).lineLimit(3)
                        .accessibilityAddTraits(.isHeader)
                    Text(verbatim: details.subtitle).font(FieldFont.secondary).foregroundStyle(Contour.muted)
                    if let c = details.coordinates {
                        Text(verbatim: c).font(FieldFont.mono).foregroundStyle(Contour.muted)
                    }
                    if details.queued {
                        StatusChip(text: details.queuedFailure == nil ? "details_queued" : "outbox_status_failed", tone: .warn).padding(.top, Spacing.s4)
                    }
                    if details.isDraft {
                        StatusChip(text: "Draft", tone: .warn).padding(.top, Spacing.s4)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Button(action: onClose) {
                    FieldIcon(FieldIcons.x).foregroundStyle(Contour.ink)
                        .frame(width: Spacing.touchTarget, height: Spacing.touchTarget)
                }
                .accessibilityLabel(Text("details_close"))
            }
            .padding(.leading, Spacing.s16).padding(.trailing, Spacing.s4).padding(.top, Spacing.s12).padding(.bottom, Spacing.s12)
            Rectangle().fill(Contour.border).frame(height: 1)
        }
    }

    private var section: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { fieldsOpen.toggle() } label: {
                HStack {
                    Text("details_fields").font(FieldFont.title).foregroundStyle(Contour.ink)
                    Spacer()
                    FieldIcon(fieldsOpen ? FieldIcons.chevronDown : FieldIcons.chevronRight).foregroundStyle(Contour.muted)
                }
                .padding(.horizontal, Spacing.s16).frame(minHeight: 56)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(fieldsOpen ? "details_collapse" : "details_expand"))
            if fieldsOpen {
                ForEach(details.fields) { f in
                    VStack(alignment: .leading, spacing: Spacing.s4) {
                        Text(verbatim: f.label).font(FieldFont.secondary).foregroundStyle(Contour.muted)
                        Text(verbatim: f.value).font(FieldFont.body).foregroundStyle(Contour.ink)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if let service = details.photoService?.service {
                            ForEach(f.files) { file in
                                FileOpenButton(file: file, service: service)
                            }
                        }
                    }
                    .padding(.horizontal, Spacing.s16).padding(.vertical, Spacing.s12)
                    Rectangle().fill(Contour.border).frame(height: 1).padding(.leading, Spacing.s16)
                }
            }
        }
    }

    private var lastEdited: String? {
        guard let stamp = details.lastEditedAt, let date = DraftSummary.date(stamp) else { return nil }
        let when = date.formatted(date: .abbreviated, time: .shortened)
        if let by = details.lastEditedBy { return String(format: String(localized: "details_last_edited_by"), by, when) }
        return String(format: String(localized: "details_last_edited"), when)
    }
}

/// One related table under a feature: "Sampling visits · 11", its newest three records (all of them after "See all"),
/// and "Add sampling visit". The words come from the table's own names, never a fixed word.
struct RelatedCardView: View {
    let card: RelatedCard
    let onAdd: (() -> Void)?
    var onOpen: ((RelatedCardRow) -> Void)?
    @State private var open = true
    @State private var all = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { open.toggle() } label: {
                HStack {
                    Text(verbatim: card.unavailable ? card.link.label : "\(card.link.label) \u{00B7} \(card.countText)").font(FieldFont.title).foregroundStyle(Contour.ink)
                    Spacer()
                    FieldIcon(open ? FieldIcons.chevronDown : FieldIcons.chevronRight).foregroundStyle(Contour.muted)
                }
                .padding(.horizontal, Spacing.s16).frame(minHeight: 56)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("related.\(card.link.childLayerKey)")
            if open {
                if card.rows.isEmpty {
                    Text(card.unavailable ? "related_unavailable" : "related_none").font(FieldFont.body).foregroundStyle(Contour.muted)
                        .padding(.horizontal, Spacing.s16).padding(.bottom, Spacing.s12)
                        .accessibilityIdentifier("related.empty.\(card.link.childLayerKey)")
                }
                let shown = all ? card.rows : Array(card.rows.prefix(RelatedRows.preview))
                ForEach(shown) { row in
                    let content = HStack(spacing: Spacing.s8) {
                        VStack(alignment: .leading, spacing: Spacing.s4) {
                            Text(verbatim: row.title).font(FieldFont.body).foregroundStyle(Contour.ink)
                            if let sub = row.subtitle { Text(verbatim: sub).font(FieldFont.secondary).foregroundStyle(Contour.muted) }
                        }
                        Spacer()
                        if row.pending { Text("related_unsent").font(FieldFont.caption).foregroundStyle(Contour.warn) }
                    }
                    .padding(.horizontal, Spacing.s16).padding(.vertical, Spacing.s12).frame(minHeight: 56)
                    .contentShape(Rectangle())
                    if let onOpen {
                        // Opens the record on its own sheet, with a way back to this one.
                        Button { onOpen(row) } label: { content }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("related.row.\(row.globalId)")
                    } else {
                        content
                    }
                    Rectangle().fill(Contour.border).frame(height: 1).padding(.leading, Spacing.s16)
                }
                if card.rows.count > RelatedRows.preview {
                    Button { all.toggle() } label: {
                        Text(verbatim: all ? String(localized: "related_show_fewer") : String(format: String(localized: "related_see_all"), card.count)).font(FieldFont.body).foregroundStyle(Contour.accent)
                            .frame(maxWidth: .infinity, minHeight: Spacing.touchTarget)
                    }
                }
                if card.canAdd, let onAdd {
                    Button(action: onAdd) {
                        HStack(spacing: Spacing.s8) {
                            FieldIcon(FieldIcons.plus)
                            Text(verbatim: String(format: String(localized: "related_add"), RelatedRows.addName(card.link.recordName, language: Locale.current.language.languageCode?.identifier ?? "en")))
                        }
                    }
                    .buttonStyle(SecondaryButtonStyle())
                    .accessibilityIdentifier("related.add.\(card.link.childLayerKey)")
                    .padding(.horizontal, Spacing.s16).padding(.vertical, Spacing.s12)
                }
            }
        }
    }
}

/// A big action: icon over a label, at least 72 pt tall. [primary] fills it. Android's `ActionTile`.
private struct ActionTile: View {
    let icon: String
    let label: LocalizedStringKey
    var primary = false
    let id: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(spacing: Spacing.s4) {
                FieldIcon(icon)
                Text(label).font(FieldFont.secondary).lineLimit(1).minimumScaleFactor(0.7)
            }
            .foregroundStyle(primary ? Contour.accentInk : Contour.ink)
            .frame(maxWidth: .infinity, minHeight: 72)
            .padding(.horizontal, Spacing.s4)
            .background(primary ? Contour.accent : Contour.surface2, in: RoundedRectangle(cornerRadius: Radius.md))
        }
        .accessibilityIdentifier(id)
    }
}
