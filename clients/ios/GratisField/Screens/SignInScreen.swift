// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// Screen 1a: the picture, the logo and the way in. A new install sees one big button (the address is typed after tapping it);
/// someone who has signed in before sees Continue for the last portal. Both keep the full form one tap away.
struct SignInScreen: View {
    @EnvironmentObject private var model: AppModel
    @State private var scanning = false
    @State private var entering = false

    /// On a short phone the picture keeps its place but the logo shrinks and moves up, so every action shows without scrolling.
    private func compact(_ geo: GeometryProxy) -> Bool { geo.size.height < 700 }
    private func logoSize(_ geo: GeometryProxy) -> CGFloat { compact(geo) ? 72 : 96 }

    private var last: SavedPortal? { model.savedPortals.first }
    private var returning: Bool { !model.portalLocked && last != nil && !entering && model.pendingLink == nil }
    private var collapsed: Bool {
        !model.portalLocked && last == nil && !entering && model.pendingLink == nil && model.portalUrl.isEmpty
    }

    var body: some View {
        GeometryReader { geo in
            ZStack {
                entryTeal.ignoresSafeArea()
                EntryBackdrop()
                ScrollView {
                    VStack(spacing: Spacing.s12) {
                        Spacer().frame(height: geo.size.height * (compact(geo) ? 0.115 : 0.26))
                        Image("BrandMark").resizable().scaledToFit().frame(width: logoSize(geo), height: logoSize(geo))
                            .clipShape(RoundedRectangle(cornerRadius: logoSize(geo) / 4))
                            .shadow(color: .black.opacity(0.3), radius: 12, y: 6)
                            .background { GPSPulse(logo: logoSize(geo)).frame(width: logoSize(geo) * 2 + 4, height: logoSize(geo) * 2 + 4).allowsHitTesting(false) }
                            .accessibilityHidden(true)
                        Spacer().frame(height: compact(geo) ? 0 : 24)
                        hero(geo)
                        Spacer().frame(height: compact(geo) ? 0 : Spacing.s24)
                        ForEach(model.heldWorks.filter { !$0.dismissed }) { HeldWorkCard(held: $0) }
                        if let link = model.pendingLink {
                            // The host is named so a link to a look-alike portal is seen before anyone signs in there.
                            Text(String(format: String(localized: "link_sign_in_first"), URL(string: link.portal)?.host ?? link.portal))
                                .font(FieldFont.secondary).foregroundStyle(.white).multilineTextAlignment(.center)
                        }
                        if model.busy { ProgressView().tint(.white).frame(maxWidth: .infinity) }
                        if model.portalLocked {
                            // The organization fixes the address: it is shown, not typed.
                            Text(String(format: String(localized: "signin_managed_address"), URL(string: model.portalUrl)?.host ?? model.portalUrl))
                                .font(FieldFont.body).foregroundStyle(.white).multilineTextAlignment(.center)
                                .accessibilityIdentifier("signin.managed_address")
                        } else if !returning && !collapsed {
                            portalField
                        }
                        if let portal = model.portal {
                            Text("\(portal.name) (\(AppVersion.portalLabel(portal.version)))").font(FieldFont.secondary).foregroundStyle(.white.opacity(0.85))
                        }
                        actions
                        if let error = model.error {
                            Text(error).font(FieldFont.secondary).foregroundStyle(Color(red: 1, green: 0.71, blue: 0.67))
                                .multilineTextAlignment(.center)
                                .accessibilityIdentifier("signin.error")
                        }
                        if !model.savedPortals.isEmpty, !model.portalLocked, entering {
                            Text("signin_saved_title").font(FieldFont.label).foregroundStyle(.white).padding(.top, Spacing.s8)
                            SavedPortalCards(portals: model.savedPortals, onPick: { p in Task { await model.signIn(to: p) } }, onForget: model.forgetPortal)
                                .disabled(model.busy)
                        }
                        Spacer().frame(height: Spacing.s24)
                    }
                    .padding(.horizontal, Spacing.s24)
                    .frame(maxWidth: 520)
                    .frame(maxWidth: .infinity)
                }
            }
        }
        // The picture is teal in light and dark alike, so the status bar keeps light icons here.
        .preferredColorScheme(.dark)
        .alert("signin_confirm_title", isPresented: Binding(get: { model.confirmIssuer != nil }, set: { _ in })) {
            // The system also sets the binding to false when any button is tapped. It must not cancel here: that ran before
            // Continue's task and cleared the held sign-in, so Continue did nothing and the person was back at sign-in.
            // Cancel clears it itself, and the model clears it when Continue is used.
            Button("signin_confirm_continue") { Task { await model.confirmSignIn() } }
            Button("dialog_cancel", role: .cancel) { model.cancelSignInConfirm() }
        } message: {
            if let c = model.confirmIssuer {
                if c.fromLink {
                    Text(String(format: String(localized: "signin_confirm_new_portal"), c.portalHost))
                } else {
                    Text(String(format: String(localized: "signin_confirm_body"), c.portalHost, c.issuerHost)
                         + (c.apiHost.map { "\n\n" + String(format: String(localized: "signin_confirm_api"), $0) } ?? ""))
                }
            }
        }
        .fullScreenCover(isPresented: $scanning) {
            ScannerScreen(formats: [.qr]) { code in
                scanning = false
                if let code { model.acceptScannedLink(code) }
            }
        }
    }

    /// The logo's caption: the app name and a line about it, or the welcome back message with the last portal.
    @ViewBuilder private func hero(_ geo: GeometryProxy) -> some View {
        if returning, let last {
            Text("entry_welcome_back").font(.title.bold()).foregroundStyle(.white).multilineTextAlignment(.center)
                .accessibilityAddTraits(.isHeader)
            Text("entry_last_portal").font(FieldFont.body).foregroundStyle(.white.opacity(0.85)).multilineTextAlignment(.center)
            Text(last.url.hasPrefix("https://") ? String(last.url.dropFirst(8)).trimmingTrailingSlashes() : last.url.trimmingTrailingSlashes()).font(.headline).foregroundStyle(.white).multilineTextAlignment(.center)
                .accessibilityIdentifier("signin.last_portal")
        } else {
            (Text("GratisGIS").fontWeight(.bold) + Text(" Field").fontWeight(.light))
                .font(.title).foregroundStyle(.white).multilineTextAlignment(.center)
                .accessibilityElement(children: .ignore).accessibilityLabel(Text("app_name")).accessibilityAddTraits(.isHeader)
            if collapsed || !compact(geo) {
                Text("entry_tagline").font(FieldFont.body).foregroundStyle(.white.opacity(0.85)).multilineTextAlignment(.center)
            }
        }
    }

    /// The address is shown without its https:// so a long one fits; the scheme is added back when it is used.
    private var portalField: some View {
        VStack(alignment: .leading, spacing: Spacing.s8) {
            Text("signin_portal_url").font(FieldFont.label).foregroundStyle(.white.opacity(0.9))
            TextField("", text: Binding(get: { model.portalUrl.hasPrefix("https://") ? String(model.portalUrl.dropFirst(8)) : model.portalUrl }, set: model.setPortalUrl),
                      prompt: Text("portal.example.org").foregroundColor(Color.white.opacity(0.6)))
                .textContentType(.URL)
                .keyboardType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.go)
                .onSubmit { Task { await model.signIn() } }
                .font(FieldFont.body)
                .foregroundStyle(.white)
                .tint(.white)
                .padding(Spacing.s12)
                .frame(minHeight: Spacing.touchTarget)
                .background(Color.white.opacity(0.14), in: RoundedRectangle(cornerRadius: Radius.md))
                .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(Color.white.opacity(0.45), lineWidth: 1.5))
                .disabled(model.busy)
                .accessibilityIdentifier("signin.portal_url")
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private var actions: some View {
        if returning, let last {
            Button { Task { await model.signIn(to: last) } } label: { Text("entry_continue") }
                .buttonStyle(EntryPrimaryStyle()).disabled(model.busy)
                .accessibilityIdentifier("signin.continue")
            Button { entering = true } label: { Text("entry_other_portal") }
                .buttonStyle(EntrySecondaryStyle()).disabled(model.busy)
                .accessibilityIdentifier("signin.other")
            scanLink
        } else if collapsed {
            Button { entering = true } label: { Text("entry_sign_in_portal") }
                .buttonStyle(EntryPrimaryStyle()).disabled(model.busy)
                .accessibilityIdentifier("signin.start")
        } else {
            Button { Task { await model.signIn() } } label: { Text("signin_button") }
                .buttonStyle(EntryPrimaryStyle())
                .disabled(model.busy || AppModel.normalized(model.portalUrl).isEmpty)
                .accessibilityIdentifier("signin.button")
        }
        if !model.portalLocked && !returning {
            // A collection QR code from the portal (#1815): it carries the portal and the collection.
            Button { scanning = true } label: { Text("signin_scan") }
                .buttonStyle(EntrySecondaryStyle()).disabled(model.busy)
                .accessibilityIdentifier("signin.scan")
            Button {
                model.setPortalUrl("demo.gratisgis.org")
                Task { await model.signIn() }
            } label: { Text("entry_try_demo").font(FieldFont.rowTitle).foregroundStyle(.white).frame(minHeight: Spacing.touchTarget) }
                .disabled(model.busy)
                .accessibilityIdentifier("signin.demo")
        }
        // Shown once this phone has seen a portal that requires its identity provider: the way in for the emergency local admin.
        if model.portal?.auth.providerOnly != nil {
            Button { Task { await model.signIn(local: true) } } label: { Text("signin_local").foregroundStyle(.white) }
                .disabled(model.busy)
                .accessibilityIdentifier("signin.local")
        }
    }

    private var scanLink: some View {
        Button { scanning = true } label: { Text("signin_scan").font(FieldFont.rowTitle).foregroundStyle(.white).frame(minHeight: Spacing.touchTarget) }
            .disabled(model.busy)
            .accessibilityIdentifier("signin.scan")
    }
}

/// The filled action on the picture: white with teal text, 56pt tall.
private struct EntryPrimaryStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(FieldFont.rowTitle)
            .foregroundStyle(entryTeal)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity, minHeight: Spacing.commitButton)
            .padding(.horizontal, 12)
            .background(Color.white.opacity(isEnabled ? (configuration.isPressed ? 0.85 : 1) : 0.5), in: RoundedRectangle(cornerRadius: Radius.md))
    }
}

/// The quieter action on the picture: glass with a white outline and white text, 56pt tall.
private struct EntrySecondaryStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(FieldFont.rowTitle)
            .foregroundStyle(Color.white.opacity(isEnabled ? 1 : 0.5))
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity, minHeight: Spacing.commitButton)
            .padding(.horizontal, 12)
            .background(Color.white.opacity(configuration.isPressed ? 0.24 : 0.14), in: RoundedRectangle(cornerRadius: Radius.md))
            .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(Color.white.opacity(0.35), lineWidth: 1))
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
                    let vm = outbox.model ?? model.makeHeldOutboxViewModel(held)
                    outbox.model = vm
                    await vm.saveRescue()
                    outbox.files = vm.rescueFiles
                }
            } label: { Text("held_save") }
                .buttonStyle(PrimaryButtonStyle())
                .accessibilityIdentifier("held.save")
            Button { Task { await model.finishHeld(held) } } label: { Text("held_done") }
                .buttonStyle(SecondaryButtonStyle())
                .accessibilityIdentifier("held.done")
        }
        .sheet(isPresented: Binding(get: { !outbox.files.isEmpty }, set: { if !$0 { outbox.files = []; outbox.model?.rescueFiles = [] } })) {
            ShareSheet(items: outbox.files)
        }
    }
}

/// The notice shown while the phone waits to move to the portal device management now requires. Closing it is always
/// possible; it comes back on the next return to the app. One short message, one main button, and the rest under More options.
struct ManagedSwitchSheet: View {
    @EnvironmentObject private var model: AppModel
    let openOutbox: () -> Void
    @StateObject private var copy = SwitchCopy()
    @State private var more = false

    private func message(_ p: AppModel.PendingSwitch) -> String {
        var parts = [String(format: String(localized: "managed_switch_intro"), p.newHost)]
        if p.waiting > 0 {
            parts.append(String.localizedStringWithFormat(NSLocalizedString("managed_switch_changes", comment: ""), p.waiting, p.oldHost))
        }
        if p.drafts > 0 {
            parts.append(String.localizedStringWithFormat(NSLocalizedString("managed_switch_forms", comment: ""), p.drafts))
        }
        if p.unreachable && !p.needsSignIn {
            parts.append(String(format: String(localized: "managed_switch_unreachable"), p.oldHost))
        }
        return parts.joined(separator: " ")
    }

    var body: some View {
        if let p = model.pendingSwitch {
            VStack(alignment: .leading, spacing: Spacing.s12) {
                Text("managed_switch_title").font(FieldFont.headline).foregroundStyle(Contour.ink)
                if p.confirming {
                    Text(String(format: String(localized: "managed_switch_confirm"), p.waiting + p.drafts, p.newHost))
                        .font(FieldFont.secondary).foregroundStyle(Contour.ink)
                    Button { saveCopy() } label: { Text("managed_switch_save_copy") }.buttonStyle(SecondaryButtonStyle())
                    Button { model.switchAnyway() } label: { Text("managed_switch_anyway") }
                        .buttonStyle(PrimaryButtonStyle()).accessibilityIdentifier("managed.switch_confirm")
                    Button { model.cancelSwitchAnyway() } label: { Text("dialog_cancel") }.buttonStyle(SecondaryButtonStyle())
                } else {
                    Text(message(p)).font(FieldFont.secondary).foregroundStyle(Contour.ink)
                    // One main button: Send now, or Sign in again when the old sign-in has expired.
                    if p.needsSignIn {
                        Button { model.signInAgainForSwitch() } label: { Text(String(format: String(localized: "managed_switch_sign_in_again"), p.oldHost)) }
                            .buttonStyle(PrimaryButtonStyle()).accessibilityIdentifier("managed.sign_in_again")
                    } else {
                        Button { model.sendNowForSwitch() } label: { Text("managed_switch_send") }
                            .buttonStyle(PrimaryButtonStyle()).accessibilityIdentifier("managed.send_now")
                    }
                    Button { model.dismissSwitchNotice() } label: { Text("managed_switch_close") }
                        .buttonStyle(SecondaryButtonStyle()).accessibilityIdentifier("managed.close")
                    if more {
                        Button { model.dismissSwitchNotice(); openOutbox() } label: { Text("managed_switch_open_unsent") }
                            .buttonStyle(SecondaryButtonStyle()).accessibilityIdentifier("managed.open_unsent")
                        Button { saveCopy() } label: { Text("managed_switch_save_copy") }
                            .buttonStyle(SecondaryButtonStyle()).accessibilityIdentifier("managed.save_copy")
                        Button { model.askSwitchAnyway() } label: { Text("managed_switch_anyway") }
                            .buttonStyle(SecondaryButtonStyle()).accessibilityIdentifier("managed.switch_anyway")
                    } else {
                        Button { more = true } label: { Text("managed_switch_more").font(FieldFont.secondary).foregroundStyle(Contour.muted) }
                            .accessibilityIdentifier("managed.more")
                    }
                }
            }
            .padding(Spacing.s24)
            .frame(maxWidth: 520)
            .sheet(isPresented: Binding(get: { !copy.files.isEmpty }, set: { if !$0 { copy.files = []; copy.model?.rescueFiles = [] } })) {
                ShareSheet(items: copy.files)
            }
        }
    }

    private func saveCopy() {
        Task {
            let vm = copy.model ?? model.makeSwitchOutboxViewModel()
            copy.model = vm
            await vm.saveRescue()
            copy.files = vm.rescueFiles
        }
    }
}

@MainActor
private final class HeldOutbox: ObservableObject {
    var model: OutboxViewModel?
    @Published var files: [URL] = []
}

@MainActor
private final class SwitchCopy: ObservableObject {
    var model: OutboxViewModel?
    @Published var files: [URL] = []
}
