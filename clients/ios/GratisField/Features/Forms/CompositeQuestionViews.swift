// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// A consent question: the author's text, then a box that says "I agree". Ticking it stores when it was ticked (the web
/// does the same). The text is shown whole, never cut, since agreeing to text you could not read is no agreement
/// (Android `AcknowledgeQuestion`).
struct AcknowledgeQuestionView: View {
    let question: FormQuestion
    let path: String
    let label: String
    let checked: Bool
    let at: String?
    let enabled: Bool
    /// The new state, and the words that were on screen: the author's text and the words beside the box.
    let onChange: (Bool, String?, String) -> Void

    /// The words beside the box.
    private var agreeShown: String {
        if let agree = question.agreeLabel, !agree.trimmingCharacters(in: .whitespaces).isEmpty { return agree }
        return String(localized: "form_agree_default")
    }

    /// When the box was ticked, in the phone's own time zone and language (the stored text is UTC). Unreadable text is
    /// shown as stored.
    static func tickedAtText(_ at: String, timeZone: TimeZone = .current, locale: Locale = .current) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let date = f.date(from: at) ?? ISO8601DateFormatter().date(from: at) else { return at }
        let out = DateFormatter()
        out.timeZone = timeZone
        out.locale = locale
        out.dateStyle = .medium
        out.timeStyle = .short
        return out.string(from: date)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s8) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            if let text = question.body, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(verbatim: text)
                    .font(FieldFont.body)
                    .foregroundStyle(Contour.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("form.ack.body.\(path)")
            }
            Button { onChange(!checked, question.body, agreeShown) } label: {
                HStack(alignment: .center, spacing: Spacing.s8) {
                    Image(systemName: checked ? "checkmark.square.fill" : "square")
                        .font(.system(size: 26))
                        .foregroundStyle(checked ? Contour.accent : Contour.muted)
                    VStack(alignment: .leading, spacing: 2) {
                        if let agree = question.agreeLabel, !agree.trimmingCharacters(in: .whitespaces).isEmpty {
                            Text(verbatim: agree).font(FieldFont.body).foregroundStyle(Contour.ink)
                        } else {
                            Text("form_agree_default").font(FieldFont.body).foregroundStyle(Contour.ink)
                        }
                        if checked, let at { Text(verbatim: Self.tickedAtText(at)).font(FieldFont.caption).foregroundStyle(Contour.muted) }
                    }
                    Spacer(minLength: 0)
                }
                .frame(minHeight: Spacing.touchTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!enabled)
            .accessibilityAddTraits(checked ? .isSelected : [])
            .accessibilityIdentifier("form.input.\(path)")
        }
    }
}

/// A name or an address: one box per part, in the order the author listed them (the web's order). An empty part is
/// left out of the answer, and no parts at all means no answer (Android `PartsQuestion`).
struct PartsQuestionView: View {
    let question: FormQuestion
    let path: String
    let label: String
    let value: [String: String]
    let enabled: Bool
    let onChange: ([String: String]) -> Void
    /// The boxes keep their own text: the engine round trip is asynchronous, and a box fed from it drops keystrokes.
    @State private var local: [String: String] = [:]

    /// The parts asked for, in the author's order, limited to the ones the schema knows.
    static func parts(for q: FormQuestion) -> [String] {
        let known = q.kind == .name ? FormReadout.nameOrder : FormReadout.addressOrder
        let asked = q.components.isEmpty ? (q.kind == .name ? ["first", "last"] : known) : q.components
        return asked.filter { known.contains($0) }
    }

    private func title(_ part: String) -> String {
        switch part {
        case "prefix": return String(localized: "form_name_prefix")
        case "first": return String(localized: "form_name_first")
        case "middle": return String(localized: "form_name_middle")
        case "last": return String(localized: "form_name_last")
        case "suffix": return String(localized: "form_name_suffix")
        case "street1": return String(localized: "form_address_street1")
        case "street2": return String(localized: "form_address_street2")
        case "city": return String(localized: "form_address_city")
        case "region": return String(localized: "form_address_region")
        case "postal": return String(localized: "form_address_postal")
        case "country": return String(localized: "form_address_country")
        default: return part
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s8) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            ForEach(Self.parts(for: question), id: \.self) { part in
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: title(part)).font(FieldFont.caption).foregroundStyle(Contour.muted)
                    TextField("", text: Binding(
                        get: { local[part] ?? "" },
                        set: { next in
                            local[part] = next
                            onChange(local)
                        }
                    ))
                    .textFieldStyle(.roundedBorder)
                    .textInputAutocapitalization(.words)
                    .disabled(!enabled)
                    .accessibilityLabel(Text(verbatim: "\(label), \(title(part))"))
                    .accessibilityIdentifier("form.input.\(path).\(part)")
                }
            }
        }
        .onAppear { local = value }
        .onChange(of: value) { next in
            if next != local.filter({ !$0.value.isEmpty }) { local = next }
        }
    }
}
