// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// Screen 1a: the portal address and the button that opens the sign-in sheet.
struct SignInScreen: View {
    @EnvironmentObject private var model: AppModel
    @State private var scanning = false

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s16) {
            Spacer()
            Image("BrandMark").resizable().scaledToFit().frame(width: 72, height: 72)
                .clipShape(RoundedRectangle(cornerRadius: 16)).accessibilityHidden(true)
            Text("app_name").font(FieldFont.headline).foregroundStyle(Contour.ink)
            if let held = model.held, !held.dismissed { HeldWorkCard(held: held) }
            if let link = model.pendingLink {
                // The host is named so a link to a look-alike portal is seen before anyone signs in there.
                Text(String(format: String(localized: "link_sign_in_first"), URL(string: link.portal)?.host ?? link.portal))
                    .font(FieldFont.secondary).foregroundStyle(Contour.ink)
            }
            if model.busy { ProgressView().frame(maxWidth: .infinity) }
            if model.portalLocked {
                // The organization fixes the address: it is shown, not typed.
                Text(String(format: String(localized: "signin_managed_address"), URL(string: model.portalUrl)?.host ?? model.portalUrl))
                    .font(FieldFont.body).foregroundStyle(Contour.ink)
                    .accessibilityIdentifier("signin.managed_address")
            } else {
                VStack(alignment: .leading, spacing: Spacing.s8) {
                    Text("signin_portal_url").font(FieldFont.label).foregroundStyle(Contour.ink)
                    TextField("portal.example.org", text: Binding(get: { model.portalUrl }, set: model.setPortalUrl))
                        .textContentType(.URL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.go)
                        .onSubmit { Task { await model.signIn() } }
                        .font(FieldFont.body)
                        .padding(Spacing.s12)
                        .frame(minHeight: Spacing.touchTarget)
                        .background(Contour.surface1, in: RoundedRectangle(cornerRadius: Radius.md))
                        .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(Contour.border, lineWidth: 1.5))
                        .disabled(model.busy)
                        .accessibilityIdentifier("signin.portal_url")
                }
            }
            if let portal = model.portal {
                Text("\(portal.name) (\(AppVersion.portalLabel(portal.version)))").font(FieldFont.secondary).foregroundStyle(Contour.muted)
            }
            Button { Task { await model.signIn() } } label: { Text("signin_button") }
                .buttonStyle(PrimaryButtonStyle())
                .disabled(model.busy || AppModel.normalized(model.portalUrl).isEmpty)
                .accessibilityIdentifier("signin.button")
            // A collection QR code from the portal (#1815): it carries the portal and the collection.
            if !model.portalLocked {
                Button { scanning = true } label: { Text("signin_scan") }
                    .buttonStyle(SecondaryButtonStyle())
                    .disabled(model.busy)
                    .accessibilityIdentifier("signin.scan")
            }
            if let error = model.error {
                Text(error).font(FieldFont.secondary).foregroundStyle(Contour.danger)
                    .accessibilityIdentifier("signin.error")
            }
            if !model.savedPortals.isEmpty, !model.portalLocked {
                Text("signin_saved_title").font(FieldFont.label).foregroundStyle(Contour.ink).padding(.top, Spacing.s8)
                ScrollView {
                    SavedPortalCards(portals: model.savedPortals, onPick: { p in Task { await model.signIn(to: p) } }, onForget: model.forgetPortal)
                }
                .disabled(model.busy)
            }
            Spacer()
            Spacer()
        }
        .alert("signin_confirm_title", isPresented: Binding(get: { model.confirmIssuer != nil }, set: { _ in })) {
            // The system also sets the binding to false when any button is tapped. It must not cancel here: that ran before
            // Continue's task and cleared the held sign-in, so Continue did nothing and the person was back at sign-in.
            // Cancel clears it itself, and the model clears it when Continue is used.
            Button("signin_confirm_continue") { Task { await model.confirmSignIn() } }
            Button("dialog_cancel", role: .cancel) { model.cancelSignInConfirm() }
        } message: {
            if let c = model.confirmIssuer {
                Text(String(format: String(localized: "signin_confirm_body"), c.portalHost, c.issuerHost)
                     + (c.apiHost.map { "\n\n" + String(format: String(localized: "signin_confirm_api"), $0) } ?? ""))
            }
        }
        .padding(Spacing.s24)
        .frame(maxWidth: 520)
        .frame(maxWidth: .infinity)
        .background(Contour.surface0)
        .fullScreenCover(isPresented: $scanning) {
            ScannerScreen(formats: [.qr]) { code in
                scanning = false
                if let code { model.acceptScannedLink(code) }
            }
        }
    }
}

/// Unsent work kept on the phone after the portal removed the account: counts, a rescue file, and Done.
private struct HeldWorkCard: View {
    @EnvironmentObject private var model: AppModel
    let held: HeldWork
    @StateObject private var outbox = HeldOutbox()

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s8) {
            Text(String(format: String(localized: "held_title"), held.portalHost)).font(FieldFont.label).foregroundStyle(Contour.ink)
                .accessibilityIdentifier("held.title")
            Text(String(format: String(localized: "held_body"), held.edits, held.drafts, held.photos))
                .font(FieldFont.secondary).foregroundStyle(Contour.ink)
            if held.clearUnsent {
                Text("held_will_clear").font(FieldFont.secondary).foregroundStyle(Contour.ink)
            }
            Button {
                Task {
                    let vm = outbox.model ?? model.makeHeldOutboxViewModel()
                    outbox.model = vm
                    await vm.saveRescue()
                    outbox.files = vm.rescueFiles
                }
            } label: { Text("held_save") }
                .buttonStyle(PrimaryButtonStyle())
                .accessibilityIdentifier("held.save")
            Button { Task { await model.finishHeld() } } label: { Text("held_done") }
                .buttonStyle(SecondaryButtonStyle())
                .accessibilityIdentifier("held.done")
        }
        .sheet(isPresented: Binding(get: { !outbox.files.isEmpty }, set: { if !$0 { outbox.files = []; outbox.model?.rescueFiles = [] } })) {
            ShareSheet(items: outbox.files)
        }
    }
}

@MainActor
private final class HeldOutbox: ObservableObject {
    var model: OutboxViewModel?
    @Published var files: [URL] = []
}
