// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// The records in the map's view, as a half sheet over the map (Android `RecordsInViewSheet`). A row picks one record
/// out on the map; Zoom, Details and Navigate then act on it. There is no selection to carry into an edit: Details owns
/// who may change what.
struct RecordsInViewSheet: View {
    @ObservedObject var model: RecordsInViewModel
    let onClose: () -> Void
    let onZoom: (ViewRecord) -> Void
    let onBack: () -> Void
    let onDetails: (ViewRecord) -> Void
    let onNavigate: (ViewRecord) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            searchAndSort
            backRow
            content
        }
        .background(Contour.surface1.ignoresSafeArea())
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("inview.sheet")
    }

    private static func count(_ n: Int) -> String { n.formatted(.number.grouping(.automatic)) }

    private var header: some View {
        HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: Spacing.s4) {
                if !model.loaded {
                    Text("inview_loading").font(FieldFont.title).foregroundStyle(Contour.ink)
                        .accessibilityIdentifier("inview.count")
                } else {
                    Text(verbatim: String(format: String(localized: "inview_count"), Self.count(model.total) + (model.capped ? "+" : "")))
                        .font(FieldFont.title).foregroundStyle(Contour.ink)
                        .accessibilityIdentifier("inview.count")
                    if model.total > model.rows.count && !model.offlineLive {
                        Text(verbatim: String(format: String(localized: "inview_capped"), Self.count(model.rows.count)))
                            .font(FieldFont.caption).foregroundStyle(Contour.muted)
                            .accessibilityIdentifier("inview.capped")
                    } else if model.capped {
                        Text("inview_capped_live").font(FieldFont.caption).foregroundStyle(Contour.muted)
                            .accessibilityIdentifier("inview.capped")
                    }
                }
            }
            Spacer()
            Button(action: onClose) {
                FieldIcon(FieldIcons.x).foregroundStyle(Contour.ink).frame(width: Spacing.touchTarget, height: Spacing.touchTarget)
            }
            .accessibilityLabel(Text("inview_close"))
            .accessibilityIdentifier("inview.close")
        }
        .padding(.leading, Spacing.gutter).padding(.trailing, Spacing.s4).padding(.top, Spacing.s8)
    }

    private var searchAndSort: some View {
        HStack(spacing: Spacing.s8) {
            HStack(spacing: Spacing.s8) {
                FieldIcon(FieldIcons.search, size: 20).foregroundStyle(Contour.muted)
                TextField(String(localized: "inview_search"), text: $model.query)
                    .font(FieldFont.body).foregroundStyle(Contour.ink)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .submitLabel(.search)
                    .accessibilityIdentifier("inview.search")
                if !model.query.isEmpty {
                    Button { model.query = "" } label: {
                        FieldIcon(FieldIcons.x, size: 20).foregroundStyle(Contour.muted)
                            .frame(width: Spacing.touchTarget, height: Spacing.touchTarget)
                    }
                    .accessibilityLabel(Text("inview_clear"))
                    .accessibilityIdentifier("inview.search.clear")
                }
            }
            .padding(.horizontal, Spacing.s12)
            .frame(minHeight: Spacing.touchTarget)
            .background(Contour.surface0, in: RoundedRectangle(cornerRadius: Radius.md))
            .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(Contour.border, lineWidth: 1))
            Menu {
                Button { model.sort = .distance } label: { Text("inview_sort_distance") }
                    .accessibilityIdentifier("inview.sort.distance")
                Button { model.sort = .edited } label: { Text("inview_sort_edited") }
                    .accessibilityIdentifier("inview.sort.edited")
                Button { model.sort = .title } label: { Text("inview_sort_title") }
                    .accessibilityIdentifier("inview.sort.title")
                ForEach(model.sortFields) { f in
                    Button { model.sort = .field(f.name) } label: { Text(verbatim: f.label) }
                        .accessibilityIdentifier("inview.sort.field.\(f.name)")
                }
            } label: {
                Text(verbatim: String(format: String(localized: "inview_sort"), sortLabel))
                    .font(FieldFont.secondary).foregroundStyle(Contour.accent).lineLimit(1)
                    .frame(minHeight: Spacing.touchTarget)
            }
            .accessibilityIdentifier("inview.sort")
        }
        .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s8)
    }

    @ViewBuilder
    private var backRow: some View {
        if model.previous != nil {
            Button(action: onBack) {
                HStack(spacing: Spacing.s8) {
                    FieldIcon(FieldIcons.arrowLeft, size: 20)
                    Text("inview_back").font(FieldFont.label).lineLimit(1)
                }
                .foregroundStyle(Contour.accent)
                .padding(.horizontal, Spacing.gutter)
                .frame(minHeight: Spacing.touchTarget, alignment: .leading)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("inview.back")
        }
    }

    private var sortLabel: String {
        switch model.sort {
        case .distance: return String(localized: "inview_sort_distance")
        case .edited: return String(localized: "inview_sort_edited")
        case .title: return String(localized: "inview_sort_title")
        case .field(let name): return model.sortFields.first { $0.name == name }?.label ?? name
        }
    }

    @ViewBuilder
    private var content: some View {
        if !model.loaded {
            Spacer()
        } else if model.rows.isEmpty {
            Text(LocalizedStringKey(emptyKey)).font(FieldFont.body).foregroundStyle(Contour.muted)
                .padding(Spacing.gutter).accessibilityIdentifier("inview.empty")
            Spacer()
        } else {
            let groups = model.groups
            let several = groups.count > 1
            ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(groups) { group in
                        let folded = several && model.folded.contains(group.layerId)
                        if several { groupHeader(group.layerId, count: group.records.count, folded: folded) }
                        if !folded {
                            ForEach(group.records) { r in
                                row(r)
                                Rectangle().fill(Contour.border).frame(height: 1).padding(.leading, Spacing.gutter)
                            }
                        }
                    }
                }
            }
            // After "Back to the previous view" the list scrolls to the row that was picked, once the earlier rows are back.
            .onChange(of: model.rows) { _ in scrollBack(proxy) }
            .onAppear { scrollBack(proxy) }
            // The camera may not have moved (nothing new is read): after a moment the current rows will do.
            .task(id: model.scrollBackTo) {
                guard model.scrollBackTo != nil else { return }
                try? await Task.sleep(nanoseconds: 4_000_000_000)
                if !Task.isCancelled { scrollBack(proxy, force: true) }
            }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("inview.list")
        }
    }

    private func scrollBack(_ proxy: ScrollViewProxy, force: Bool = false) {
        guard let want = model.scrollBackTo, force || model.reads > want.afterReads,
              model.rows.contains(where: { $0.id == want.id }) else { return }
        model.scrollBackTo = nil
        proxy.scrollTo(want.id, anchor: .center)
    }

    private var emptyKey: String {
        if model.offlineLive { return "inview_offline_live" }
        if model.unreachable { return "inview_unreachable" }
        if model.noRecordsAtAll { return "inview_none_on_phone" }
        return model.query.trimmingCharacters(in: .whitespaces).isEmpty ? "inview_empty" : "inview_no_match"
    }

    private func groupHeader(_ layerId: String, count: Int, folded: Bool) -> some View {
        let title = model.layerTitles[layerId] ?? ""
        return Button {
            if folded { model.folded.remove(layerId) } else { model.folded.insert(layerId) }
        } label: {
            HStack(spacing: Spacing.s8) {
                FieldIcon(folded ? FieldIcons.chevronRight : FieldIcons.chevronDown, size: 20).foregroundStyle(Contour.muted)
                Text(verbatim: title).font(FieldFont.rowTitle).foregroundStyle(Contour.ink).lineLimit(1)
                Spacer()
                Text(verbatim: Self.count(count)).font(FieldFont.label).foregroundStyle(Contour.muted)
            }
            .padding(.horizontal, Spacing.gutter)
            .frame(minHeight: Spacing.touchTarget)
            .background(Contour.surface0)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: String(format: String(localized: "inview_group"), title, Self.count(count))))
        .accessibilityIdentifier("inview.group.\(layerId)")
    }

    private func row(_ r: ViewRecord) -> some View {
        let picked = model.picked == r.id
        return VStack(alignment: .leading, spacing: 0) {
            Button { model.picked = picked ? nil : r.id } label: {
                HStack(spacing: Spacing.s12) {
                    SymbolSwatch(symbol: model.symbols[r.id]).frame(width: 28, height: 28)
                    VStack(alignment: .leading, spacing: Spacing.s4) {
                        Text(verbatim: r.title).font(FieldFont.body).foregroundStyle(Contour.ink).lineLimit(2)
                        if !r.extras.isEmpty {
                            Text(verbatim: r.extras.joined(separator: "  ·  ")).font(FieldFont.secondary)
                                .foregroundStyle(Contour.muted).lineLimit(2)
                        }
                    }
                    Spacer(minLength: Spacing.s8)
                    if let d = model.distances[r.id] {
                        Text(verbatim: Measure.formatLength(d)).font(FieldFont.label).foregroundStyle(Contour.muted)
                            .accessibilityIdentifier("inview.away.\(r.globalId)")
                    }
                }
                .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s8)
                .frame(minHeight: 64)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(picked ? .isSelected : [])
            if picked {
                HStack(spacing: Spacing.s8) {
                    action("inview_zoom", id: "inview.zoom") { onZoom(r) }
                    action("inview_details", id: "inview.details") { onDetails(r) }
                    action("details_navigate", id: "inview.navigate") { onNavigate(r) }
                }
                .padding(.horizontal, Spacing.gutter).padding(.bottom, Spacing.s12)
            }
        }
        .background(picked ? Contour.surface2 : Color.clear)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("inview.row.\(r.globalId)")
        .id(r.id)
    }

    private func action(_ key: String, id: String, _ run: @escaping () -> Void) -> some View {
        Button(action: run) {
            Text(LocalizedStringKey(key)).font(FieldFont.label).foregroundStyle(Contour.accent).lineLimit(1)
                .frame(maxWidth: .infinity, minHeight: Spacing.touchTarget)
                .background(Contour.surface1, in: RoundedRectangle(cornerRadius: Radius.md))
                .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(Contour.border, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(id)
    }
}
