// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// Scan to find (Android `ScanToFind`). A full-screen scanner reads a tag, the code is looked up on the phone (or the
/// portal, for a collection drawn live), and then: one match opens, several are listed to pick from, and none offers to
/// add a new feature with the code already in its barcode question.
struct ScanToFindView: View {
    let lookup: (String) async -> LookupResult
    let onOpen: (AssetHit) -> Void
    let onAddNew: (String) -> Void
    let onClose: () -> Void

    private enum Stage {
        case scanning
        case done(String, LookupResult)
    }

    @State private var stage: Stage = .scanning
    @State private var looking = false

    var body: some View {
        switch stage {
        case .scanning:
            ScannerScreen(formats: BarcodeFormats.types(for: [])) { code in
                guard let code else { onClose(); return }
                guard !looking else { return }
                looking = true
                Task {
                    let result = await lookup(code)
                    looking = false
                    if case .found(let hits) = result, hits.count == 1, let one = hits.first {
                        onOpen(one)
                    } else {
                        stage = .done(code, result)
                    }
                }
            }
        case .done(let code, let result):
            resultView(code: code, result: result)
        }
    }

    @ViewBuilder
    private func resultView(code: String, result: LookupResult) -> some View {
        switch result {
        case .found(let hits):
            NavigationStack {
                List(hits) { hit in
                    Button { onOpen(hit) } label: {
                        VStack(alignment: .leading, spacing: Spacing.s4) {
                            Text(verbatim: hit.title).font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
                            Text(verbatim: hit.layerLabel).font(FieldFont.secondary).foregroundStyle(Contour.muted)
                        }
                        .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
                    }
                    .buttonStyle(.plain)
                    .listRowBackground(Contour.surface1)
                    .accessibilityIdentifier("scan.match")
                }
                .scrollContentBackground(.hidden)
                .background(Contour.surface0)
                .navigationTitle(Text(verbatim: String(format: String(localized: "scan_several"), code)))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button(String(localized: "scan_close"), action: onClose) } }
            }
        case .notFound:
            message(title: "scan_none_title", body: String(format: String(localized: "scan_none_body"), code), id: "scan.none") {
                Button { onAddNew(code) } label: { Text("scan_add_new").frame(maxWidth: .infinity, minHeight: 48) }
                    .buttonStyle(.borderedProminent).accessibilityIdentifier("scan.add")
                again
            }
        case .unavailable:
            message(title: "scan_unavailable_title", body: String(localized: "scan_unavailable_body"), id: "scan.unavailable") { again }
        case .notDownloaded:
            message(title: "scan_not_downloaded_title", body: String(localized: "scan_not_downloaded_body"), id: "scan.not_downloaded") { EmptyView() }
        }
    }

    private var again: some View {
        Button { stage = .scanning } label: { Text("scan_again").frame(maxWidth: .infinity, minHeight: 48) }
            .buttonStyle(.bordered).accessibilityIdentifier("scan.again")
    }

    private func message<Actions: View>(title: LocalizedStringKey, body: String, id: String,
                                        @ViewBuilder actions: () -> Actions) -> some View {
        VStack(alignment: .leading, spacing: Spacing.s16) {
            Spacer()
            Text(title).font(FieldFont.headline).foregroundStyle(Contour.ink)
            Text(verbatim: body).font(FieldFont.body).foregroundStyle(Contour.muted).accessibilityIdentifier(id)
            actions()
            Button(role: .cancel, action: onClose) { Text("scan_close").frame(maxWidth: .infinity, minHeight: 48) }
                .buttonStyle(.bordered)
            Spacer()
        }
        .padding(Spacing.gutter)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Contour.surface0.ignoresSafeArea())
    }
}
