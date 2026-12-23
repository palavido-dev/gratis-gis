// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// When a slider's answer is stored. A finger drags the thumb (`onEditingChanged` brackets the drag) and the answer is
/// stored when it lifts. VoiceOver's swipe up or down changes the value without any `onEditingChanged`, so a change
/// that no finger is making is stored at once.
struct SliderCommit: Equatable {
    private(set) var touching = false
    /// True while a finger is down and has moved the thumb.
    private(set) var dragging = false

    /// The value changed to `value`. Returns what to store now, or nil to wait for the finger to lift.
    mutating func moved(to value: Double) -> Double? {
        if touching { dragging = true; return nil }
        return value
    }

    /// The finger went down (`true`) or lifted (`false`). Returns what to store on lift.
    mutating func editing(_ on: Bool, position: Double) -> Double? {
        touching = on
        if on { return nil }
        dragging = false
        return position
    }
}

/// A range slider (the portal's `slider`). It shows no value until it is touched, so an unanswered question is not
/// mistaken for an answer of the minimum. The value snaps to the author's step (Android `SliderQuestion`).
struct SliderQuestionView: View {
    let question: FormQuestion
    let path: String
    let label: String
    let value: Double?
    let enabled: Bool
    let onChange: (Double?) -> Void
    /// What the thumb shows while it is dragged; the answer is stored when the finger lifts.
    @State private var position: Double = 0
    @State private var commit = SliderCommit()

    private var lo: Double { question.min ?? 0 }
    private var hi: Double { let h = question.max ?? 100; return h > lo ? h : lo + 1 }
    private var step: Double { let s = question.step ?? 1; return s > 0 ? s : 1 }
    private var shown: Bool { value != nil || commit.dragging }

    /// The nearest step from the minimum, kept inside the range and free of floating point dust.
    static func snap(_ v: Double, lo: Double, hi: Double, step: Double) -> Double {
        let s = lo + ((v - lo) / step).rounded() * step
        return (Swift.min(Swift.max(s, lo), hi) * 1_000_000).rounded() / 1_000_000
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            Text(verbatim: shown ? AnswerCodec.numberText(position) : String(localized: "form_slider_unanswered"))
                .font(FieldFont.title)
                .foregroundStyle(shown ? Contour.ink : Contour.muted)
                .accessibilityIdentifier("form.slider.value.\(path)")
            Slider(
                value: Binding(
                    get: { position },
                    set: {
                        position = Self.snap($0, lo: lo, hi: hi, step: step)
                        if let stored = commit.moved(to: position) { onChange(stored) }
                    }
                ),
                in: lo...hi,
                onEditingChanged: { editing in
                    if let stored = commit.editing(editing, position: position) { onChange(stored) }
                }
            )
            .tint(Contour.accent)
            .frame(minHeight: Spacing.touchTarget)
            .disabled(!enabled)
            .accessibilityLabel(Text(verbatim: label))
            .accessibilityIdentifier("form.slider.\(path)")
            HStack {
                Text(verbatim: AnswerCodec.numberText(lo))
                Spacer()
                Text(verbatim: AnswerCodec.numberText(hi))
            }
            .font(FieldFont.caption).foregroundStyle(Contour.muted)
            if value != nil && enabled { Button("form_clear") { onChange(nil) } }
        }
        .onAppear { position = value ?? lo }
        .onChange(of: value) { next in if !commit.dragging { position = next ?? lo } }
    }
}

/// A row of stars, hearts or thumbs. Tap the third to give three (Android `RatingQuestion`).
struct RatingQuestionView: View {
    let question: FormQuestion
    let path: String
    let label: String
    let value: Double?
    let enabled: Bool
    let onChange: (Double?) -> Void

    private var count: Int { Swift.min(Swift.max(Int(question.max ?? 5), 1), 10) }
    private var glyph: String {
        switch question.shape {
        case "heart": return "\u{2665}"
        case "thumb": return "\u{1F44D}"
        default: return "\u{2605}"
        }
    }

    var body: some View {
        let current = Int(value ?? 0)
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 0) {
                    ForEach(1...count, id: \.self) { n in
                        Button { onChange(Double(n)) } label: {
                            Text(verbatim: glyph)
                                .font(.system(size: 28))
                                .foregroundStyle(n <= current ? Contour.accent : Contour.muted)
                                .opacity(n <= current ? 1 : 0.4)
                                .frame(width: Spacing.touchTarget, height: Spacing.touchTarget)
                        }
                        .buttonStyle(.plain)
                        .disabled(!enabled)
                        .accessibilityLabel(Text(verbatim: String(format: String(localized: "form_scale_point"), n, count)))
                        .accessibilityAddTraits(n == current ? .isSelected : [])
                        .accessibilityIdentifier("form.rating.\(path).\(n)")
                    }
                }
            }
            if value != nil && enabled { Button("form_clear") { onChange(nil) } }
        }
    }
}

/// A likert row (1 to the author's number of points, a word at each end) or an NPS scale (0 to 10). A long scale wraps
/// onto a second row so each button stays wide enough for a thumb (Android `ScaleQuestion`).
struct ScaleQuestionView: View {
    let question: FormQuestion
    let path: String
    let label: String
    let value: Double?
    let enabled: Bool
    let onChange: (Double?) -> Void

    private var isNps: Bool { question.kind == .nps }

    private var values: [Int] { isNps ? Array(0...10) : Array(1...Swift.min(Swift.max(question.points ?? 5, 2), 11)) }

    private var perRow: Int { values.count <= 7 ? values.count : (values.count + 1) / 2 }

    private var rows: [[Int]] {
        stride(from: 0, to: values.count, by: perRow).map { Array(values[$0..<Swift.min($0 + perRow, values.count)]) }
    }

    var body: some View {
        let selected = value.map { Int($0) }
        let left = question.leftLabel ?? (isNps ? String(localized: "form_nps_low") : nil)
        let right = question.rightLabel ?? (isNps ? String(localized: "form_nps_high") : nil)
        VStack(alignment: .leading, spacing: Spacing.s8) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            if isNps, let caption = question.caption {
                Text(verbatim: caption).font(FieldFont.caption).foregroundStyle(Contour.muted)
            }
            ForEach(rows.indices, id: \.self) { r in
                HStack(spacing: 6) {
                    ForEach(rows[r], id: \.self) { n in button(n, on: n == selected) }
                    // A short last row keeps the buttons the same width as the row above.
                    ForEach(0..<(perRow - rows[r].count), id: \.self) { _ in
                        Color.clear.frame(maxWidth: .infinity, minHeight: Spacing.touchTarget)
                    }
                }
            }
            if left != nil || right != nil || question.centerLabel != nil {
                HStack {
                    Text(verbatim: left ?? "").frame(maxWidth: .infinity, alignment: .leading)
                    if let center = question.centerLabel { Text(verbatim: center) }
                    Text(verbatim: right ?? "").frame(maxWidth: .infinity, alignment: .trailing)
                }
                .font(FieldFont.caption).foregroundStyle(Contour.muted)
            }
            if value != nil && enabled { Button("form_clear") { onChange(nil) } }
        }
    }

    private func button(_ n: Int, on: Bool) -> some View {
        Button { onChange(Double(n)) } label: {
            Text(verbatim: String(n))
                .font(on ? FieldFont.rowTitle : FieldFont.secondary)
                .foregroundStyle(on ? Color.white : Contour.ink)
                .frame(maxWidth: .infinity, minHeight: Spacing.touchTarget)
                .background(on ? Contour.accent : Contour.surface1, in: RoundedRectangle(cornerRadius: Radius.md))
                .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(on ? Contour.accent : Contour.border))
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityLabel(Text(verbatim: String(format: String(localized: "form_scale_point"), n, values.last ?? n)))
        .accessibilityAddTraits(on ? .isSelected : [])
        .accessibilityIdentifier("form.scale.\(path).\(n)")
    }
}
