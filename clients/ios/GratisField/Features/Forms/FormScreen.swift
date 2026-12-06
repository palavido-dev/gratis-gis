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
    let onClose: () -> Void
    /// Set by a host that autosaves a draft: Back keeps it, and this throws the record away after a confirmation.
    var onDiscard: (() -> Void)?

    @State private var confirmingDiscard = false

    var body: some View {
        VStack(spacing: 0) {
            if controller.ready {
                if let failure = controller.failure {
                    Text(verbatim: failure).font(FieldFont.caption).foregroundStyle(Contour.danger)
                        .padding(.horizontal, Spacing.s16).padding(.top, Spacing.s8)
                }
                content
                Divider()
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
        .navigationTitle(Text(verbatim: title))
        .navigationBarTitleDisplayMode(.inline)
        .navigationBarBackButtonHidden(true)
        .toolbar {
            ToolbarItem(placement: .navigationBarLeading) {
                Button(String(localized: "form_back")) { back() }
            }
            if onDiscard != nil {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button(String(localized: "form_discard"), role: .destructive) { confirmingDiscard = true }
                }
            }
        }
        .confirmationDialog(
            String(localized: onDiscard == nil ? "edit_discard_title" : "form_discard_title"),
            isPresented: $confirmingDiscard,
            titleVisibility: .visible
        ) {
            Button(String(localized: onDiscard == nil ? "form_discard" : "form_discard_confirm"), role: .destructive) {
                if let onDiscard { onDiscard() } else { onClose() }
            }
            Button(String(localized: onDiscard == nil ? "edit_discard_keep" : "form_discard_keep"), role: .cancel) {}
        } message: {
            Text(String(localized: onDiscard == nil ? "edit_discard_body" : "form_discard_message"))
        }
    }

    private var pages: [(position: Int, page: FormPage)] { controller.shownPages }
    private var paged: Bool { pages.count > 1 }
    private var pageIndex: Int { controller.currentIndex }
    private var isLastPage: Bool { pageIndex >= pages.count - 1 }

    private var content: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Spacing.s16) {
                if paged, pages.indices.contains(pageIndex) {
                    Text(String(format: String(localized: "form_page_of"), pageIndex + 1, pages.count))
                        .font(FieldFont.caption)
                        .foregroundStyle(Contour.muted)
                    Text(verbatim: pages[pageIndex].page.title)
                        .font(FieldFont.title)
                        .foregroundStyle(Contour.ink)
                }
                FormContentView(questions: visibleQuestions, controller: controller, host: host)
            }
            .padding(Spacing.s16)
        }
        .scrollDismissesKeyboard(.interactively)
    }

    private var visibleQuestions: [FormQuestion] {
        if paged, pages.indices.contains(pageIndex) { return pages[pageIndex].page.questions }
        return controller.model.questions
    }

    private var footer: some View {
        HStack(spacing: Spacing.s12) {
            if paged, pageIndex > 0 {
                Button(String(localized: "form_back")) { controller.pageKey = pages[pageIndex - 1].position }
                    .buttonStyle(.bordered)
            }
            Spacer()
            if paged, !isLastPage {
                Button(String(localized: "form_next")) { controller.pageKey = pages[pageIndex + 1].position }
                    .buttonStyle(.borderedProminent)
            } else {
                Button(String(localized: "form_submit")) { runSubmit() }
                    .buttonStyle(.borderedProminent)
                    .disabled(controller.submitting)
            }
        }
        .padding(Spacing.s16)
    }

    private func back() {
        if onDiscard == nil && controller.touched { confirmingDiscard = true } else { onClose() }
    }

    private func runSubmit() {
        Task {
            if await submit() { onClose() }
        }
    }
}
