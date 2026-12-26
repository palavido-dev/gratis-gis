// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// A grid with one choice per row, as the web draws it on a phone and as Android does: a card for each row with the
/// row's label and the columns as radio choices. The answer is row id to the chosen column's value. Rows the person
/// never touched are absent; Clear takes a row's value out (not offered where every row is required). A row the form no
/// longer has stays in the answer exactly as it is.
struct MatrixSingleView: View {
    let question: FormQuestion
    let path: String
    let label: String
    let stored: [String: JSONValue]
    let enabled: Bool
    let onChange: ([String: JSONValue]) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            ForEach(question.rows, id: \.id) { row in
                let picked = stored[row.id]?.stringValue
                MatrixRowHeader(path: path, row: row, hasValue: picked != nil, clearable: enabled && !question.perRowRequired) {
                    var next = stored
                    next[row.id] = nil
                    onChange(next)
                }
                ForEach(question.columns, id: \.value) { c in
                    Button {
                        var next = stored
                        next[row.id] = .string(c.value)
                        onChange(next)
                    } label: {
                        HStack {
                            Image(systemName: picked == c.value ? "largecircle.fill.circle" : "circle")
                                .foregroundStyle(picked == c.value ? Contour.info : Contour.muted).accessibilityHidden(true)
                            Text(verbatim: c.label).foregroundStyle(Contour.ink)
                            Spacer()
                        }
                        .frame(minHeight: Spacing.touchTarget)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!enabled)
                    .accessibilityAddTraits(picked == c.value ? .isSelected : [])
                    .accessibilityIdentifier("form.matrix.cell.\(path).\(row.id).\(c.value)")
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("form.input.\(path)")
    }
}

/// A grid with one rating per row (stars, hearts or thumbs, the question's own number of them). The answer is row id to
/// a whole number from 1 up.
struct MatrixRatingView: View {
    let question: FormQuestion
    let path: String
    let label: String
    let stored: [String: JSONValue]
    let enabled: Bool
    let onChange: ([String: JSONValue]) -> Void

    private var count: Int { Swift.min(Swift.max(Int(question.max ?? 5), 1), 10) }
    private var glyph: String {
        switch question.shape {
        case "heart": return "\u{2665}"
        case "thumb": return "\u{1F44D}"
        default: return "\u{2605}"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            ForEach(question.rows, id: \.id) { row in
                let current = AnswerCodec.toNumber(stored[row.id]).map { Int($0) } ?? 0
                MatrixRowHeader(path: path, row: row, hasValue: stored[row.id] != nil, clearable: enabled && !question.perRowRequired) {
                    var next = stored
                    next[row.id] = nil
                    onChange(next)
                }
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 0) {
                        ForEach(1...count, id: \.self) { n in
                            Button {
                                var next = stored
                                next[row.id] = .number(Double(n))
                                onChange(next)
                            } label: {
                                Text(verbatim: glyph)
                                    .font(.system(size: 28))
                                    .foregroundStyle(n <= current ? Contour.accent : Contour.muted)
                                    .opacity(n <= current ? 1 : 0.4)
                                    .frame(width: Spacing.touchTarget, height: Spacing.touchTarget)
                            }
                            .buttonStyle(.plain)
                            .disabled(!enabled)
                            .accessibilityLabel(Text(verbatim: "\(row.label): " + String(format: String(localized: "form_scale_point"), n, count)))
                            .accessibilityAddTraits(n == current ? .isSelected : [])
                            .accessibilityIdentifier("form.matrix.star.\(path).\(row.id).\(n)")
                        }
                    }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("form.input.\(path)")
    }
}

/// A row's title, with its Clear when the row has a value that may be taken out.
private struct MatrixRowHeader: View {
    let path: String
    let row: MatrixRow
    let hasValue: Bool
    let clearable: Bool
    let onClear: () -> Void

    var body: some View {
        HStack {
            Text(verbatim: row.label).font(FieldFont.label).foregroundStyle(Contour.ink)
            Spacer()
            if hasValue && clearable {
                Button("form_clear", action: onClear)
                    .accessibilityLabel(Text(verbatim: String(format: String(localized: "form_matrix_clear_row"), row.label)))
                    .accessibilityIdentifier("form.matrix.clear.\(path).\(row.id)")
            }
        }
        .padding(.top, Spacing.s8)
        .accessibilityIdentifier("form.matrix.row.\(path).\(row.id)")
    }
}
