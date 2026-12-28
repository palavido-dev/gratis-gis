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
    /// The form has complained, so the rows still to answer are marked.
    let showMissing: Bool
    let onChange: ([String: JSONValue]) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            ForEach(question.rows, id: \.id) { row in
                let picked = stored[row.id]?.stringValue
                MatrixRowHeader(path: path, row: row, hasValue: picked != nil, clearable: enabled && !question.perRowRequired,
                                missing: showMissing && question.perRowRequired && picked == nil) {
                    var next = stored
                    next[row.id] = nil
                    onChange(next)
                }
                if let picked, !question.columns.contains(where: { $0.value == picked }) {
                    MatrixGoneNote(path: path, rowId: row.id, saved: picked)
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
                    // A screen reader hears the row with each choice, since every row offers the same columns.
                    .accessibilityLabel(Text(verbatim: "\(row.label): \(c.label)"))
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
    let showMissing: Bool
    let onChange: ([String: JSONValue]) -> Void

    /// The glyph grows with the person's text size, and so does its box, so nothing clips at the largest sizes.
    @ScaledMetric(relativeTo: .title) private var glyphSize: CGFloat = 28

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
                MatrixRowHeader(path: path, row: row, hasValue: stored[row.id] != nil, clearable: enabled && !question.perRowRequired,
                                missing: showMissing && question.perRowRequired && stored[row.id] == nil) {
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
                                    .font(.system(size: glyphSize))
                                    .foregroundStyle(n <= current ? Contour.accent : Contour.muted)
                                    .opacity(n <= current ? 1 : 0.4)
                                    .frame(minWidth: Spacing.touchTarget, minHeight: Spacing.touchTarget)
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

/// A grid with several choices per row: each row is a card of checkable choices. The answer is row id to the list of
/// chosen column values in the order they were chosen (as the web does); a row with none left is taken out, and the last
/// one leaves `{}`. A row at its maximum stops offering the unchosen columns. A saved column the form no longer offers
/// stays in the list and is named.
struct MatrixMultiView: View {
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
                let chosen: [String] = {
                    if case .array(let items)? = stored[row.id] { return items.compactMap { $0.stringValue } }
                    return []
                }()
                let gone = chosen.filter { v in !question.columns.contains(where: { $0.value == v }) }
                let full = question.perRowMax.map { chosen.count >= $0 } ?? false
                MatrixRowHeader(path: path, row: row, hasValue: !chosen.isEmpty, clearable: enabled, missing: false) {
                    var next = stored
                    next[row.id] = nil
                    onChange(next)
                }
                if !gone.isEmpty { MatrixGoneNote(path: path, rowId: row.id, saved: gone.joined(separator: ", ")) }
                ForEach(question.columns, id: \.value) { c in
                    let on = chosen.contains(c.value)
                    Button {
                        let list = on ? chosen.filter { $0 != c.value } : chosen + [c.value]
                        var next = stored
                        next[row.id] = list.isEmpty ? nil : JSONValue.array(list.map { JSONValue.string($0) })
                        onChange(next)
                    } label: {
                        HStack {
                            Image(systemName: on ? "checkmark.square.fill" : "square")
                                .foregroundStyle(on ? Contour.info : Contour.muted).accessibilityHidden(true)
                            Text(verbatim: c.label).foregroundStyle(Contour.ink)
                            Spacer()
                        }
                        .frame(minHeight: Spacing.touchTarget)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!enabled || (!on && full))
                    .accessibilityLabel(Text(verbatim: "\(row.label): \(c.label)"))
                    .accessibilityAddTraits(on ? .isSelected : [])
                    .accessibilityIdentifier("form.matrix.cell.\(path).\(row.id).\(c.value)")
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("form.input.\(path)")
    }
}

/// A grid with a dropdown for each column of each row. The answer is row id to an object of column value to the chosen
/// value; a column left unset has no key, a row with nothing is taken out, and the last one leaves `{}`. Other keys in a
/// row (a column the form no longer has) stay exactly as they were.
struct MatrixDropdownView: View {
    let question: FormQuestion
    let path: String
    let label: String
    let stored: [String: JSONValue]
    let enabled: Bool
    let onChange: ([String: JSONValue]) -> Void

    private func setCell(_ row: String, _ col: String, _ choice: String?) {
        var cells: [String: JSONValue] = {
            if case .object(let o)? = stored[row] { return o }
            return [:]
        }()
        cells[col] = choice.map { JSONValue.string($0) }
        var next = stored
        next[row] = cells.isEmpty ? nil : .object(cells)
        onChange(next)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            ForEach(question.rows, id: \.id) { row in
                let cells: [String: JSONValue] = {
                    if case .object(let o)? = stored[row.id] { return o }
                    return [:]
                }()
                MatrixRowHeader(path: path, row: row, hasValue: !cells.isEmpty, clearable: enabled, missing: false) {
                    var next = stored
                    next[row.id] = nil
                    onChange(next)
                }
                ForEach(question.columns, id: \.value) { c in
                    let picked = cells[c.value]?.stringValue.flatMap { $0.isEmpty ? nil : $0 }
                    let known = picked.flatMap { v in c.choices.first(where: { $0.value == v }) }
                    let shown: String = {
                        guard let picked else { return String(localized: "form_choose") }
                        if let known { return known.label }
                        return String(format: String(localized: "form_matrix_gone"), picked)
                    }()
                    VStack(alignment: .leading, spacing: 0) {
                        Text(verbatim: c.label).font(FieldFont.caption).foregroundStyle(Contour.muted)
                        Menu {
                            if picked != nil {
                                Button("form_clear") { setCell(row.id, c.value, nil) }
                                    .accessibilityIdentifier("form.matrix.drop.none.\(path).\(row.id).\(c.value)")
                            }
                            ForEach(c.choices, id: \.value) { ch in
                                Button(ch.label) { setCell(row.id, c.value, ch.value) }
                                    .accessibilityIdentifier("form.matrix.drop.item.\(path).\(row.id).\(c.value).\(ch.value)")
                            }
                        } label: {
                            HStack {
                                Text(verbatim: shown).foregroundStyle(picked == nil ? Contour.muted : Contour.ink)
                                Spacer()
                                Image(systemName: "chevron.up.chevron.down").foregroundStyle(Contour.muted).accessibilityHidden(true)
                            }
                            .padding(Spacing.s12)
                            .frame(minHeight: Spacing.touchTarget)
                            .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(Contour.muted.opacity(0.4)))
                        }
                        .disabled(!enabled)
                        .accessibilityLabel(Text(verbatim: "\(row.label), \(c.label): \(shown)"))
                        .accessibilityIdentifier("form.matrix.drop.\(path).\(row.id).\(c.value)")
                    }
                    .padding(.top, Spacing.s4)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("form.input.\(path)")
    }
}

/// A row's title, with "Required" while it is still to answer and its Clear when the row has a value that may be taken
/// out. The container keeps its children's identifiers (a bare identifier on it would replace theirs).
private struct MatrixRowHeader: View {
    let path: String
    let row: MatrixRow
    let hasValue: Bool
    let clearable: Bool
    let missing: Bool
    let onClear: () -> Void

    var body: some View {
        HStack {
            VStack(alignment: .leading, spacing: 0) {
                Text(verbatim: row.label).font(FieldFont.label).foregroundStyle(Contour.ink)
                if missing {
                    Text("form_required").font(FieldFont.caption).foregroundStyle(Contour.danger)
                        .accessibilityIdentifier("form.matrix.missing.\(path).\(row.id)")
                }
            }
            Spacer()
            if hasValue && clearable {
                Button("form_clear", action: onClear)
                    .accessibilityLabel(Text(verbatim: String(format: String(localized: "form_matrix_clear_row"), row.label)))
                    .accessibilityIdentifier("form.matrix.clear.\(path).\(row.id)")
            }
        }
        .padding(.top, Spacing.s8)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("form.matrix.row.\(path).\(row.id)")
    }
}

/// Names a saved answer the form no longer offers, so a row with no choice marked does not look unanswered.
private struct MatrixGoneNote: View {
    let path: String
    let rowId: String
    let saved: String

    var body: some View {
        Text(verbatim: String(format: String(localized: "form_matrix_gone"), saved))
            .font(FieldFont.caption).foregroundStyle(Contour.muted)
            .accessibilityIdentifier("form.matrix.gone.\(path).\(rowId)")
    }
}
