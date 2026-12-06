// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// A whole form on screen: one scroll without page breaks, one page at a time with them (Back and Next, then
/// Submit on the last page). Leaving after a change asks first, so a stray swipe never loses what was typed.
/// What happens to a valid submission, and on leaving, is the caller's: `onSubmit` and `onClose`.
struct FormScreen: View {
    @ObservedObject var controller: FormController
    var host = FormHost()
    let title: String
    /// Called with what to save once the form validates. Return false to stay on the form.
    let onSubmit: (SubmitOutcome) async -> Bool
    let onClose: () -> Void

    @State private var confirmingDiscard = false

    var body: some View {
        VStack(spacing: 0) {
            if controller.ready {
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
        }
        .confirmationDialog(
            String(localized: "edit_discard_title"),
            isPresented: $confirmingDiscard,
            titleVisibility: .visible
        ) {
            Button(String(localized: "form_discard"), role: .destructive) { onClose() }
            Button(String(localized: "edit_discard_keep"), role: .cancel) {}
        } message: {
            Text(String(localized: "edit_discard_body"))
        }
    }

    private var pages: [FormPage] { controller.model.pages }
    private var pageIndex: Int { min(max(controller.pageIndex, 0), max(pages.count - 1, 0)) }
    private var isLastPage: Bool { pageIndex >= pages.count - 1 }

    private var content: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Spacing.s16) {
                if controller.model.paged, pages.indices.contains(pageIndex) {
                    Text(String(format: String(localized: "form_page_of"), pageIndex + 1, pages.count))
                        .font(FieldFont.caption)
                        .foregroundStyle(Contour.muted)
                    Text(verbatim: pages[pageIndex].title)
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
        if controller.model.paged, pages.indices.contains(pageIndex) { return pages[pageIndex].questions }
        return controller.model.questions
    }

    private var footer: some View {
        HStack(spacing: Spacing.s12) {
            if controller.model.paged, pageIndex > 0 {
                Button(String(localized: "form_back")) { controller.pageIndex = pageIndex - 1 }
                    .buttonStyle(.bordered)
            }
            Spacer()
            if controller.model.paged, !isLastPage {
                Button(String(localized: "form_next")) { controller.pageIndex = pageIndex + 1 }
                    .buttonStyle(.borderedProminent)
            } else {
                Button(String(localized: "form_submit")) { submit() }
                    .buttonStyle(.borderedProminent)
                    .disabled(controller.submitting)
            }
        }
        .padding(Spacing.s16)
    }

    private func back() {
        if controller.touched { confirmingDiscard = true } else { onClose() }
    }

    private func submit() {
        Task {
            guard let outcome = await controller.submit() else { return }
            if case .valid = outcome { _ = await onSubmit(outcome) }
        }
    }
}
