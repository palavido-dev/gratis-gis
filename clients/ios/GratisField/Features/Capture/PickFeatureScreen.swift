// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// Choose a feature of another layer for a form: a search box and a list, nearest first when the phone knows where it is,
/// each row with how far away it is so two with the same name can be told apart. The layer is the phone's own copy for the
/// collection, else the portal (with a signal), else the screen says it is not here. Only a reference is saved. Same layout
/// as Android's `PickFeatureScreen`.
struct PickFeatureScreen: View {
    let question: FormQuestion
    let source: PickSource
    let near: LatLon?
    let onPick: (JSONValue) -> Void
    let onCancel: () -> Void
    @StateObject private var net = ConnectivityMonitor()
    @State private var query = ""
    @State private var result: PickSource.Search?
    @State private var loading = true

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: Spacing.s8) {
                if question.sourceItemId == nil {
                    Text("pick_no_source").font(FieldFont.body).accessibilityIdentifier("form.pick.nosource")
                } else {
                    TextField(String(localized: "pick_search"), text: $query)
                        .textFieldStyle(.roundedBorder)
                        .autocorrectionDisabled()
                        .accessibilityIdentifier("form.pick.search")
                    switch result {
                    case nil:
                        Text("pick_loading").font(FieldFont.body)
                    case .notAvailable?:
                        Text("pick_not_here").font(FieldFont.body).accessibilityIdentifier("form.pick.nothere")
                    case .found(let layerKey, let items, let kept)?:
                        if !kept { Text("pick_from_portal").font(FieldFont.caption).foregroundStyle(Contour.muted) }
                        if items.isEmpty && !loading {
                            Text("pick_none_found").font(FieldFont.body).accessibilityIdentifier("form.pick.empty")
                        }
                        List(items, id: \.id) { c in
                            Button {
                                if let itemId = question.sourceItemId {
                                    source.remember(PickAnswer.Pick(itemId: itemId, layerKey: layerKey, featureId: c.id), name: c.name)
                                    onPick(PickAnswer.answer(itemId: itemId, layerKey: layerKey, featureId: c.id))
                                }
                            } label: {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(verbatim: c.name.isEmpty ? String(localized: "pick_unnamed") : c.name).font(FieldFont.body).foregroundStyle(Contour.ink)
                                    if let near, let at = c.at {
                                        Text(verbatim: Self.away(Geo.distanceM(near.lat, near.lon, at.lat, at.lon)))
                                            .font(FieldFont.caption).foregroundStyle(Contour.muted)
                                            .accessibilityIdentifier("form.pick.away.\(c.id)")
                                    }
                                }
                                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            }
                            .accessibilityIdentifier("form.pick.row.\(c.id)")
                        }
                        .listStyle(.plain)
                        .accessibilityIdentifier("form.pick.list")
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(Spacing.s12)
            .navigationTitle(question.label.isEmpty ? String(localized: "pick_title") : question.label)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("dialog_cancel") { onCancel() }.accessibilityIdentifier("form.pick.back")
                }
            }
        }
        .accessibilityIdentifier("form.pick.screen")
        .task(id: "\(query)|\(net.online)") {
            guard let itemId = question.sourceItemId else { return }
            // A typed search waits for a pause in the typing; the first list does not.
            if !query.trimmingCharacters(in: .whitespaces).isEmpty { try? await Task.sleep(nanoseconds: 300_000_000) }
            if Task.isCancelled { return }
            loading = true
            let found = await source.search(itemId: itemId, layerKey: question.sourceLayerKey, query: query, near: near, online: net.online)
            if Task.isCancelled { return }
            result = found
            loading = false
        }
    }

    /// "120 m" under a kilometre, else "1.4 km", in the phone's own units.
    static func away(_ metres: Double) -> String { Measure.formatLength(metres) }
}
