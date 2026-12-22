// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// Loads the rows of the Saved today and My submissions lists for a collection from `since`.
typealias RecentLoader = (_ collectionId: String, _ since: Date) async -> [RecentRow]

/// One line of either list: the layer's name, what was done and when, and where it is on its way to the portal
/// (Android `RecentLine`).
struct RecentLine: View {
    let row: RecentRow
    /// Saved today also says what was done ("Added · 3:42 PM"); My submissions lists only additions, so only the time.
    var showsOp = true

    var body: some View {
        HStack(spacing: Spacing.s12) {
            SymbolSwatch(symbol: row.symbol)
            VStack(alignment: .leading, spacing: Spacing.s4) {
                Text(verbatim: RecentModel.headline(row)).font(FieldFont.body).foregroundStyle(Contour.ink).lineLimit(2)
                Text(verbatim: subtitle).font(FieldFont.secondary).foregroundStyle(Contour.muted).lineLimit(2)
            }
            Spacer(minLength: 0)
            chip
        }
        .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s8)
        .frame(minHeight: 64)
        .contentShape(Rectangle())
    }

    private var subtitle: String {
        // What the headline does not say: the record's title under a class, the layer, what was done, then the time.
        RecentModel.subline(row, time: row.at.formatted(date: .omitted, time: .shortened), op: showsOp ? opText : nil)
    }

    private var opText: String {
        switch row.op {
        case "insert": return String(localized: "recent_op_insert")
        case "delete": return String(localized: "recent_op_delete")
        case "photo": return String(localized: "recent_op_photo")
        default: return String(localized: "recent_op_update")
        }
    }

    @ViewBuilder private var chip: some View {
        switch row.state {
        case .sent: StatusChip(text: "recent_state_sent", tone: .success, icon: FieldIcons.checkCircle)
        case .waiting: StatusChip(text: "recent_state_waiting", tone: .warn, icon: FieldIcons.cloudUpload)
        case .sending: StatusChip(text: "recent_state_sending", tone: .info, icon: FieldIcons.cloudUpload)
        case .photos: StatusChip(text: "recent_state_photos", tone: .info, icon: FieldIcons.image)
        case .failed: StatusChip(text: "recent_state_failed", tone: .danger, icon: FieldIcons.alertTriangle)
        }
    }
}

/// What this phone saved today in the collection on the map, newest first. A tap closes the sheet and `onPick`
/// zooms to the feature and opens it (Android `RecentSheet`).
struct RecentSheet: View {
    let collectionId: String
    let load: RecentLoader
    let onPick: (RecentRow) -> Void
    let onClose: () -> Void
    @EnvironmentObject private var app: AppModel
    @State private var allRows: [RecentRow] = []
    @State private var layerFilter: String?
    private var rows: [RecentRow] { RecentModel.filtered(allRows, layerId: layerFilter) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("recent_title").font(FieldFont.title).foregroundStyle(Contour.ink)
                Spacer()
                Button(action: onClose) {
                    FieldIcon(FieldIcons.x).foregroundStyle(Contour.ink).frame(width: Spacing.touchTarget, height: Spacing.touchTarget)
                }
                .accessibilityLabel(Text("details_close"))
            }
            .padding(.leading, Spacing.gutter).padding(.trailing, Spacing.s4).padding(.top, Spacing.s8)
            LayerFilterChips(layers: RecentModel.layersOf(allRows), selected: $layerFilter)
            if allRows.isEmpty {
                Text("recent_empty").font(FieldFont.body).foregroundStyle(Contour.muted)
                    .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s16)
                Spacer()
            } else {
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(rows) { row in
                            Button { onPick(row) } label: { RecentLine(row: row) }
                                .buttonStyle(.plain)
                                .accessibilityHint(Text("recent_show"))
                            Rectangle().fill(Contour.border).frame(height: 1).padding(.leading, Spacing.gutter)
                        }
                    }
                }
            }
        }
        .background(Contour.surface1.ignoresSafeArea())
        .task(id: app.syncGeneration) { allRows = await load(collectionId, RecentModel.startOfToday(Date())) }
    }
}

/// What this phone submitted to one collection in the last two weeks, newest first and grouped by day, with where each
/// one is on its way to the portal. A sent one opens its details; one still waiting opens the Outbox. Several a day is
/// normal, so nothing here warns about duplicates (Android `SubmissionsScreen`).
struct SubmissionsScreen: View {
    let collectionId: String
    let load: RecentLoader
    let details: ((String, String, String) async -> FeatureDetails?)?
    @EnvironmentObject private var app: AppModel
    @EnvironmentObject private var router: AppRouter
    @State private var allRows: [RecentRow] = []
    @State private var layerFilter: String?
    @State private var shown: FeatureDetails?
    @State private var trail = DetailsTrail.empty
    @Environment(\.dismiss) private var dismiss

    static let days = 14

    private var rows: [RecentRow] { RecentModel.filtered(allRows, layerId: layerFilter) }

    var body: some View {
        Group {
            if allRows.isEmpty {
                Text("submissions_empty").font(FieldFont.body).foregroundStyle(Contour.muted)
                    .padding(Spacing.gutter).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        LayerFilterChips(layers: RecentModel.layersOf(allRows), selected: $layerFilter)
                        ForEach(RecentModel.byDay(rows), id: \.day) { group in
                            Text(verbatim: Self.dayTitle(group.day)).font(FieldFont.title).foregroundStyle(Contour.ink)
                                .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s8)
                            ForEach(group.rows) { row in
                                Button { open(row) } label: { RecentLine(row: row, showsOp: false) }.buttonStyle(.plain)
                                Rectangle().fill(Contour.border).frame(height: 1).padding(.leading, Spacing.gutter)
                            }
                        }
                    }
                }
            }
        }
        .background(Contour.surface0)
        .fieldScreen(title: String(localized: "submissions_title"))
        .task(id: app.syncGeneration) {
            let since = Calendar.current.date(byAdding: .day, value: -Self.days, to: RecentModel.startOfToday(Date())) ?? Date()
            allRows = await load(collectionId, since).filter { $0.op == "insert" }
        }
        .sheet(item: Binding(get: { shown.map { DetailsItem(details: $0) } }, set: { if $0 == nil { shown = nil } })) { item in
            FeatureDetailsSheet(details: item.details, onClose: { shown = nil; trail = .empty },
                                onOpenRelated: { link, row in
                                    guard let layerId = item.details.layerId else { return }
                                    openRecord("\(link.dataLayerId)/\(link.childLayerKey)", row.globalId,
                                               trail: trail.opening(from: .init(layerId: layerId, globalId: item.details.globalId, title: item.details.title)))
                                },
                                parentTitle: trail.parentTitle,
                                onBack: trail.back.map { back in { openRecord(back.step.layerId, back.step.globalId, trail: back.rest) } })
                .presentationDetents([.medium, .large])
        }
    }

    private func open(_ row: RecentRow) {
        if row.state == .sent {
            openRecord("\(row.dataLayerId)/\(row.layerKey)", row.globalId, trail: .empty)
        } else {
            router.push(.outbox)
        }
    }

    /// Open a record on the sheet, with the records it was reached through.
    private func openRecord(_ layer: String, _ globalId: String, trail next: DetailsTrail) {
        Task {
            guard let found = await details?(collectionId, layer, globalId) else { return }
            trail = next
            shown = found
        }
    }

    /// Today, Yesterday, then the date.
    static func dayTitle(_ day: Date, now: Date = Date(), calendar: Calendar = .current) -> String {
        if calendar.isDate(day, inSameDayAs: now) { return String(localized: "submissions_today") }
        if let y = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(day, inSameDayAs: y) {
            return String(localized: "submissions_yesterday")
        }
        return day.formatted(date: .abbreviated, time: .omitted)
    }
}
