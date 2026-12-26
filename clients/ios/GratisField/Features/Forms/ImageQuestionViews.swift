// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// One picture. It shows while it loads, then the picture, or, when there is none to show (no connection and not kept
/// on the phone, refused, too big, not a picture), a line saying so. Nothing the person answers depends on it.
struct PictureView: View {
    let address: String?
    /// What VoiceOver says for the picture; nil when the words beside it already say it.
    let alt: String?
    let maxEdge: Int
    let id: String
    var fill = false

    private enum Shown { case loading, missing, ready(UIImage) }
    @State private var shown: Shown = .loading

    var body: some View {
        Group {
            switch shown {
            case .loading:
                ProgressView().accessibilityLabel(Text("form_picture_loading")).accessibilityIdentifier("\(id).loading")
            case .missing:
                Text("form_picture_unavailable").font(FieldFont.caption).foregroundStyle(Contour.muted)
                    .multilineTextAlignment(.center).padding(Spacing.s8)
                    .accessibilityIdentifier("\(id).missing")
            case .ready(let image):
                Image(uiImage: image).resizable()
                    .aspectRatio(contentMode: fill ? .fill : .fit)
                    .accessibilityHidden(alt == nil)
                    .accessibilityLabel(Text(verbatim: alt ?? ""))
                    .accessibilityIdentifier("\(id).ready")
            }
        }
        .frame(maxWidth: .infinity)
        .task(id: "\(address ?? "")|\(maxEdge)") {
            shown = .loading
            if let image = await FormPictures.shared.image(address, maxEdge: maxEdge) { shown = .ready(image) } else { shown = .missing }
        }
    }
}

/// A picture with an optional caption under it. No answer. The alternate text is the author's, else the label.
struct ImageDisplayView: View {
    let question: FormQuestion
    let path: String

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            if !question.label.isEmpty { Text(verbatim: question.label).font(FieldFont.label).foregroundStyle(Contour.ink) }
            // The label is read above the picture already, so it is not read again as the picture's name.
            PictureView(address: question.imageUrl, alt: question.alt.flatMap { !$0.isEmpty && $0 != question.label ? $0 : nil },
                        maxEdge: FormPictures.displayEdge, id: "form.image.picture.\(path)")
                .frame(minHeight: 64)
            if let caption = question.caption, !caption.isEmpty {
                Text(verbatim: caption).font(FieldFont.caption).foregroundStyle(Contour.muted)
                    .accessibilityIdentifier("form.image.caption.\(path)")
            }
        }
        .accessibilityIdentifier("form.input.\(path)")
    }
}

/// An image choice, as on the web and Android: a grid of tiles, each a picture and its label. Single choice stores the
/// value and taps again to clear; multiple stores a list. The tile reads as selected or not to VoiceOver. A held value
/// that is not a choice any more is listed under the grid so it can be taken out.
struct ImageChoiceView: View {
    let question: FormQuestion
    let path: String
    let label: String
    let stored: JSONValue?
    let enabled: Bool
    let onChange: (JSONValue?) -> Void

    var body: some View {
        let held = ImageChoices.held(question, stored)
        VStack(alignment: .leading, spacing: Spacing.s8) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            LazyVGrid(columns: [GridItem(.flexible(), spacing: Spacing.s8), GridItem(.flexible(), spacing: Spacing.s8)], spacing: Spacing.s8) {
                // Keyed by value, so a tile's state follows its choice; two choices may share a label.
                ForEach(question.choices, id: \.value) { c in tile(c, selected: held.contains(c.value), held: held) }
            }
            ForEach(ImageChoices.removed(question, held), id: \.self) { v in
                HStack {
                    Text(verbatim: v).foregroundStyle(Contour.ink)
                    Text("form_image_choice_removed").font(FieldFont.caption).foregroundStyle(Contour.danger)
                    Spacer()
                    if enabled {
                        Button { onChange(ImageChoices.without(question, held, v)) } label: {
                            Image(systemName: "xmark.circle").frame(minWidth: 44, minHeight: 44)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(Text(verbatim: "\(String(localized: "form_image_choice_remove")): \(v)"))
                        .accessibilityIdentifier("form.image.remove.\(path).\(v)")
                    }
                }
                .frame(minHeight: 44)
                .accessibilityIdentifier("form.image.removed.\(path).\(v)")
            }
        }
        .accessibilityIdentifier("form.input.\(path)")
    }

    private func tile(_ c: FormChoice, selected: Bool, held: [String]) -> some View {
        Button { onChange(ImageChoices.tap(question, held, c.value)) } label: {
            VStack(spacing: 0) {
                // The tile reads its label; the picture adds only what the author wrote that says something else.
                PictureView(address: c.imageUrl, alt: c.alt.flatMap { !$0.isEmpty && $0 != c.label ? $0 : nil }, maxEdge: FormPictures.tileEdge,
                            id: "form.image.picture.\(path).\(c.value)", fill: true)
                    .frame(maxWidth: .infinity).aspectRatio(4.0 / 3.0, contentMode: .fit).clipped()
                // A tick as well as the border, so the selection does not rest on colour alone.
                HStack(spacing: Spacing.s4) {
                    // The tick is for the eyes; VoiceOver already hears "selected".
                    if selected { Text(verbatim: "\u{2713}").accessibilityHidden(true) }
                    Text(verbatim: c.label)
                }
                .font(FieldFont.body).foregroundStyle(Contour.ink)
                .frame(maxWidth: .infinity, alignment: .leading).padding(Spacing.s8)
            }
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(selected ? Contour.accent : Contour.border, lineWidth: selected ? 3 : 1))
            .clipShape(RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("form.image.tile.\(path).\(c.value)")
    }
}
