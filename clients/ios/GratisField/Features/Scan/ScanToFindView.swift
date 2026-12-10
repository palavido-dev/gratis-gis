// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// What a scan found, kept until the scanner's cover has left so the answer can be shown over the map.
struct ScanOutcome: Identifiable, Equatable {
    let id = UUID()
    let code: String
    let result: LookupResult
}

/// What the person chose to do with a scan's answer.
enum ScanNext: Equatable {
    case open(AssetHit)
    case addNew(String)
    case again
}

/// Scan to find (Android `ScanToFind`). A full-screen scanner reads a tag and the code is looked up on the phone (or the
/// portal, for a collection drawn live). The answer is shown by `scanAnswers` over the map, like Android: a bottom
/// sheet to pick from several matches, and dialogs for none, unavailable and not downloaded.
struct ScanToFindView: View {
    let lookup: (String) async -> LookupResult
    let onResult: (ScanOutcome) -> Void
    let onClose: () -> Void

    @State private var looking = false

    var body: some View {
        ScannerScreen(formats: BarcodeFormats.types(for: [])) { code in
            guard let code else { onClose(); return }
            guard !looking else { return }
            looking = true
            Task {
                let result = await lookup(code)
                looking = false
                onResult(ScanOutcome(code: code, result: result))
            }
        }
    }
}

extension View {
    /// Shows the answer to a scan: a sheet for several matches, a dialog for the rest. `next` is called with what the
    /// person chose, after the sheet has left.
    func scanAnswers(_ outcome: Binding<ScanOutcome?>, next: @escaping (ScanNext) -> Void) -> some View {
        modifier(ScanAnswers(outcome: outcome, next: next))
    }
}

private struct ScanAnswers: ViewModifier {
    @Binding var outcome: ScanOutcome?
    let next: (ScanNext) -> Void
    @State private var chosen: ScanNext?

    private var matches: ScanOutcome? {
        if let o = outcome, case .found = o.result { return o }
        return nil
    }

    private var dialog: ScanOutcome? {
        if let o = outcome, case .found = o.result { return nil }
        return outcome
    }

    func body(content: Content) -> some View {
        content
            .sheet(item: Binding(get: { matches }, set: { if $0 == nil, matches != nil { outcome = nil } }), onDismiss: {
                let pick = chosen
                chosen = nil
                if let pick { next(pick) }
            }) { o in
                matchList(o)
            }
            .alert(dialogTitle, isPresented: Binding(get: { dialog != nil }, set: { if !$0 { outcome = nil } })) {
                dialogButtons
            } message: {
                Text(verbatim: dialogMessage)
            }
    }

    private func choose(_ pick: ScanNext) {
        chosen = pick
        outcome = nil
    }

    @ViewBuilder
    private func matchList(_ o: ScanOutcome) -> some View {
        if case .found(let hits) = o.result {
            NavigationStack {
                List(hits) { hit in
                    Button { choose(.open(hit)) } label: {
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
                .navigationTitle(Text(verbatim: String(format: String(localized: "scan_several"), o.code)))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button(String(localized: "scan_close")) { outcome = nil } }
                    ToolbarItem(placement: .confirmationAction) { Button(String(localized: "scan_again")) { choose(.again) } }
                }
            }
            .presentationDetents([.medium, .large])
        }
    }

    private var dialogTitle: Text {
        switch dialog?.result {
        case .notFound?: return Text("scan_none_title")
        case .unavailable?: return Text("scan_unavailable_title")
        default: return Text("scan_not_downloaded_title")
        }
    }

    private var dialogMessage: String {
        switch dialog?.result {
        case .notFound?: return String(format: String(localized: "scan_none_body"), dialog?.code ?? "")
        case .unavailable?: return String(localized: "scan_unavailable_body")
        default: return String(localized: "scan_not_downloaded_body")
        }
    }

    @ViewBuilder
    private var dialogButtons: some View {
        switch dialog?.result {
        case .notFound?:
            Button(String(localized: "scan_add_new")) { let c = dialog?.code ?? ""; outcome = nil; next(.addNew(c)) }
            Button(String(localized: "scan_again")) { outcome = nil; next(.again) }
            Button(String(localized: "scan_close"), role: .cancel) { outcome = nil }
        case .unavailable?:
            Button(String(localized: "scan_again")) { outcome = nil; next(.again) }
            Button(String(localized: "scan_close"), role: .cancel) { outcome = nil }
        default:
            Button(String(localized: "scan_close"), role: .cancel) { outcome = nil }
        }
    }
}
