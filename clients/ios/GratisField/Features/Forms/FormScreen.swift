// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// A whole form on screen: one scroll without page breaks, one page at a time with them (Back and Next, then
/// Submit on the last page). Leaving after a change asks first, so a stray swipe never loses what was typed;
/// a host that keeps a draft (`onDiscard` set) lets Back simply leave and puts a Discard button in its place.
/// What happens to a valid submission, and on leaving, is the caller's.
struct FormScreen: View {
    @ObservedObject var controller: FormController
    var host = FormHost()
    let title: String
    /// Validate and save. True when saved: the screen then closes. False stays, with the messages shown.
    let submit: () async -> Bool
    /// Replaces "Submit" on the last page (an edit's "Save changes").
    var submitLabel: String?
    /// Set where the form keeps a draft: a quiet "Save draft" under the main action, as on Android.
    var onSaveDraft: (() async -> Void)?
    let onClose: () -> Void
    /// Set by a host that autosaves a draft: Back keeps it, and this throws the record away after a confirmation.
    var onDiscard: (() -> Void)?
    /// Set by a host whose edit is kept when the screen is left: told before Back's confirmed discard closes the screen.
    var onDiscardEdit: (() -> Void)?
    /// A hands-free session's microphone, and what to do after "point" has saved this record.
    var voiceSession: VoiceMic?
    var onNextPoint: (() -> Void)?
    /// A hands-free session stopped before this form opened: said once on the form, then handed back as shown.
    var voiceStopped: VoiceProblem?
    var onStopShown: (() -> Void)?
    @State private var stopShown: VoiceProblem?

    @State private var confirmingDiscard = false
    @StateObject private var voice = VoiceInput()
    /// The one owner of the camera, the drawing screen, the recorders and the other screens that open over this form.
    @StateObject private var presenter = FormPresenter()
    @StateObject private var scrollLock = FormScrollLock()
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    /// With the keyboard up there is little room left, and the question being typed into must keep it: what only
    /// informs folds away until the keyboard goes, and on a phone on its side so does the Back and Next row.
    @StateObject private var keyboard = KeyboardWatcher()
    private var squeezed: Bool { keyboard.up }
    private var tight: Bool { keyboard.up && verticalSizeClass == .compact }

    var body: some View {
        VStack(spacing: 0) {
            header
            if controller.ready {
                if let failure = controller.failure {
                    Text(verbatim: failure).font(FieldFont.caption).foregroundStyle(Contour.danger)
                        .padding(.horizontal, Spacing.s16).padding(.top, Spacing.s8)
                }
                if squeezed && !voice.mic.active { EmptyView() } else if voice.supported { VoiceBar(mic: voice.mic, notice: stopShown, compact: squeezed) { voice.toggle() } } else { VoiceStoppedLine(mic: voice.mic, notice: stopShown) }
                content
                footer
            } else if let message = controller.blocked ?? controller.failure {
                Text(verbatim: message)
                    .font(FieldFont.body)
                    .foregroundStyle(Contour.muted)
                    .padding(Spacing.s16)
                Spacer()
            } else {
                Spacer()
                ProgressView()
                Spacer()
            }
        }
        .toolbar(.hidden, for: .navigationBar)
        .environment(\.formPresenter, presenter)
        .formPresentations(presenter)
        .onAppear { presenter.snapshot = { [weak controller] in controller?.snapshot ?? FormSnapshot() }; attachVoice() }
        .onChange(of: controller.snapshot) { _ in presenter.formChanged() }
        .onChange(of: controller.ready) { _ in attachVoice() }
        .onChange(of: controller.currentIndex) { _ in scrollLock.reset() }
        .onChange(of: scenePhase) { phase in
            if phase != .active { scrollLock.reset() }
            voice.mic.appVisible = phase == .active
            if phase != .active { voice.stopOwn() }
        }
        .onAppear {
            if let v = voiceStopped, stopShown == nil { stopShown = v; onStopShown?() }
        }
        .onDisappear { voice.detach() }
        .background(Contour.surface0.ignoresSafeArea())
        .confirmationDialog(
            String(localized: onDiscard == nil ? "edit_discard_title" : "form_discard_title"),
            isPresented: $confirmingDiscard,
            titleVisibility: .visible
        ) {
            Button(String(localized: onDiscard == nil ? "form_discard" : "form_discard_confirm"), role: .destructive) {
                if let onDiscard { onDiscard() } else { onDiscardEdit?(); onClose() }
            }
            Button(String(localized: onDiscard == nil ? "edit_discard_keep" : "form_discard_keep"), role: .cancel) {}
        } message: {
            Text(String(localized: onDiscard == nil ? "edit_discard_body" : "form_discard_message"))
        }
    }

    /// Back as teal text at the left, the form's title with its page and draft state under it, Discard at the right
    /// (Android `FormScreenContent`). A hairline below.
    private var header: some View {
        VStack(spacing: 0) {
            HStack(spacing: Spacing.s8) {
                Button(action: back) {
                    Text("form_back").font(FieldFont.rowTitle).foregroundStyle(Contour.accent)
                        .frame(minHeight: Spacing.touchTarget).padding(.horizontal, Spacing.s8)
                }
                VStack(alignment: .leading, spacing: 0) {
                    Text(verbatim: title).font(FieldFont.title).foregroundStyle(Contour.ink).lineLimit(1)
                    if paged, controller.ready, !squeezed {
                        Text(verbatim: String(format: String(localized: "form_page_of"), pageIndex + 1, pages.count)
                             + " \u{00B7} " + String(localized: "form_draft_saved"))
                            .font(FieldFont.caption).foregroundStyle(Contour.muted)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isHeader)
                if onDiscard != nil {
                    Button { confirmingDiscard = true } label: {
                        Text("form_discard").font(FieldFont.rowTitle).foregroundStyle(Contour.accent)
                            .frame(minHeight: Spacing.touchTarget).padding(.horizontal, Spacing.s8)
                    }
                }
            }
            .padding(.horizontal, Spacing.s8)
            .readableWidth()
            Rectangle().fill(Contour.border).frame(height: 1)
        }
        .background(Contour.surface1.ignoresSafeArea(edges: .top))
    }

    private var pages: [(position: Int, page: FormPage)] { controller.shownPages }
    private var paged: Bool { pages.count > 1 }
    private var pageIndex: Int { controller.currentIndex }
    private var isLastPage: Bool { pageIndex >= pages.count - 1 }

    /// What voice shows on the questions: listening, the one just set, and the next one waiting for an answer.
    private var voiceHints: VoiceHints {
        guard controller.ready, voice.listening else { return .none }
        return VoiceHints(on: true, lit: voice.lit,
                          next: VoiceHints.firstUnanswered(visibleQuestions, snapshot: controller.snapshot, voiceIds: voice.voiceIds))
    }

    private static func ids(_ q: FormQuestion) -> [String] { [q.id] + q.children.flatMap(ids) }

    /// A value just spoken into a question on another page: go to that page so it can be shown.
    private func showSpotlightPage(_ path: String?) {
        guard paged, let path else { return }
        let id = String(path.prefix { $0 != "[" && $0 != "." })
        if let on = pages.firstIndex(where: { shown in shown.page.questions.contains { Self.ids($0).contains(id) } }), on != pageIndex {
            controller.pageKey = pages[on].position
        }
    }

    private var content: some View {
        ScrollViewReader { proxy in
            scroller
                .environment(\.voiceHints, voiceHints)
                .onChange(of: voice.lit) { path in
                    showSpotlightPage(path)
                    // Not while the person types: the keyboard is up and they are on a question of their own.
                    guard let path, !keyboard.up else { return }
                    withAnimation { proxy.scrollTo(path, anchor: .center) }
                }
        }
    }

    private var scroller: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Spacing.s16) {
                if paged, pages.indices.contains(pageIndex) {
                    Text(verbatim: pages[pageIndex].page.title)
                        .font(FieldFont.title)
                        .foregroundStyle(Contour.ink)
                }
                if pageIndex == 0, !blockedNames.isEmpty { webBlockedNote }
                if pageIndex == 0, !host.pickMissing.isEmpty { pickMissingNote }
                FormContentView(questions: visibleQuestions, controller: controller, host: host)
                if isLastPage, let attachments = host.attachments { AttachmentsSection(model: attachments) }
            }
            .padding(.horizontal, Spacing.s24).padding(.vertical, Spacing.s8)
            .readableWidth()
        }
        .scrollDismissesKeyboard(.interactively)
        .scrollDisabled(scrollLock.locked)
        .environment(\.formScrollLock, scrollLock)
    }

    /// The required questions the phone cannot answer, named at the top of the first page and again above Submit.
    private var blockedNames: [String] { WebOnlyQuestions.blocking(WebOnlyQuestions.of(controller.model, controller.snapshot)) }

    private var webBlockedNote: some View {
        Text(String(format: String(localized: "form_web_blocked"), blockedNames.joined(separator: ", ")))
            .font(FieldFont.secondary)
            .foregroundStyle(Contour.danger)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("form.web_blocked")
    }

    private var pickMissingNote: some View {
        Text(String(format: String(localized: "form_pick_missing"), host.pickMissing.joined(separator: ", ")))
            .font(FieldFont.secondary)
            .foregroundStyle(Contour.danger)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("form.pick_missing")
    }

    private var visibleQuestions: [FormQuestion] {
        if paged, pages.indices.contains(pageIndex) { return pages[pageIndex].page.questions }
        return controller.model.questions
    }

    /// One thumb-sized row: Back (paged forms) beside a primary button that takes the rest of the width, Next or
    /// Submit, 56 pt tall (Android).
    private var footer: some View {
        VStack(spacing: 0) {
            if !tight {
            // A required question that showed up after the form opened (a new entry, one a condition revealed) is named here too.
            if isLastPage, !blockedNames.isEmpty, !squeezed { webBlockedNote.padding(.horizontal, Spacing.s24).padding(.top, Spacing.s8).readableWidth() }
            if isLastPage, !host.pickMissing.isEmpty, !squeezed { pickMissingNote.padding(.horizontal, Spacing.s24).padding(.top, Spacing.s8).readableWidth() }
            footerRow
            if let onSaveDraft, !squeezed {
                // The form saves itself as it goes, so saving a draft by hand is the quiet option under the main action.
                Button(String(localized: "form_save_draft")) { Task { await onSaveDraft() } }
                    .frame(maxWidth: .infinity, minHeight: 48)
                    .padding(.horizontal, Spacing.s24).padding(.bottom, Spacing.s8)
                    .disabled(controller.submitting)
                    .accessibilityIdentifier("form.save_draft")
            }
            }
        }
    }

    private var footerRow: some View {
        HStack(spacing: Spacing.s12) {
            if paged, pageIndex > 0 {
                Button(String(localized: "form_back")) { controller.pageKey = pages[pageIndex - 1].position }
                    .buttonStyle(SecondaryButtonStyle())
                    .frame(minWidth: 96).fixedSize(horizontal: true, vertical: false)
            }
            if paged, !isLastPage {
                Button(String(localized: "form_next")) { controller.pageKey = pages[pageIndex + 1].position }
                    .buttonStyle(PrimaryButtonStyle())
            } else {
                Button(submitLabel ?? String(localized: "form_submit")) { runSubmit() }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(controller.submitting)
            }
        }
        .padding(.horizontal, Spacing.s24).padding(.top, Spacing.s12).padding(.bottom, onSaveDraft == nil ? Spacing.s8 : 0)
        .readableWidth()
    }

    private func attachVoice() {
        if controller.ready { voice.attach(form: controller, session: voiceSession, onNextPoint: onNextPoint, submit: submit, close: onClose) }
    }

    private func back() {
        let addedPhotos = !(host.attachments?.ids.isEmpty ?? true)
        if onDiscard == nil && (controller.touched || addedPhotos) { confirmingDiscard = true } else { onClose() }
    }

    private func runSubmit() {
        Task {
            if await submit() { onClose() }
        }
    }
}
