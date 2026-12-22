// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// The control for one question. Which kind to draw is the model's; whether it is required or read-only is the
/// engine's (`state`). Photos, signatures, audio clips, files and barcodes are captured here; a type the app
/// cannot capture (or one inside a repeating group) is a web row.
struct QuestionBody: View {
    let question: FormQuestion
    let path: String
    let scope: JSONObject
    let state: QuestionState?
    @ObservedObject var controller: FormController
    let host: FormHost

    var body: some View {
        let q = question
        let required = state?.required == true
        let enabled = state?.readOnly != true
        let value = scope[q.id]
        let label = required ? "\(q.label) *" : q.label
        switch q.kind {
        case .text, .multiline, .email, .url, .phone, .number, .integer:
            TextQuestionView(question: q, path: path, label: label, stored: AnswerCodec.toText(value),
                             raw: controller.snapshot.raw[path], enabled: enabled) { text in
                controller.answer(path, AnswerCodec.fromText(q.kind, text), raw: text)
            }
        case .calculated:
            ReadOnlyValueView(label: label, text: AnswerCodec.toText(value))
        case .boolean:
            BooleanQuestionView(label: label, value: AnswerCodec.toBoolean(value), enabled: enabled) {
                controller.answer(path, AnswerCodec.fromBoolean($0))
            }
        case .selectOne:
            SelectOneView(question: q, path: path, label: label, selected: AnswerCodec.toText(value), enabled: enabled) {
                controller.answer(path, AnswerCodec.fromChoice($0))
            }
        case .selectMany:
            SelectManyView(question: q, label: label, selected: AnswerCodec.toChoices(value), enabled: enabled) {
                controller.answer(path, AnswerCodec.fromChoices($0))
            }
        case .date, .time, .dateTime:
            DateTimeView(kind: q.kind, label: label, stored: AnswerCodec.toText(value), enabled: enabled) {
                controller.answer(path, $0)
            }
        case .geopoint:
            // A question the author set to GPS or typed coordinates only has no map pick.
            let pick: (() -> Void)? = q.capture == "gps" || q.capture == "manual" ? nil : host.pickOnMap.map { open in { open(path) } }
            GeopointView(label: label, value: value, enabled: enabled, currentLocation: host.currentLocation, pickOnMap: pick) {
                controller.answer(path, $0)
            }
            .id(path)
        case .barcode:
            // The code can be typed, or scanned with the camera.
            BarcodeQuestionView(question: q, label: label, stored: AnswerCodec.toText(value),
                                raw: controller.snapshot.raw[path], enabled: enabled) { text in
                controller.answer(path, AnswerCodec.fromText(.text, text), raw: text)
            }
            .id(path)
        case .photo where host.photos != nil && controller.session.blobIds.contains(q.id):
            if let photos = host.photos {
                PhotoQuestionView(label: label, ids: AnswerCodec.toBlobIds(value), enabled: enabled, photos: photos, questionKey: q.id, maxCount: q.maxCount,
                                  stored: AnswerCodec.storedCount(value)) { ids, facts in
                    controller.setBlobs(q.id, ids: ids, facts: facts)
                }
            }
        case .signature, .audio, .file:
            if let photos = host.photos, controller.session.blobIds.contains(q.id) {
                AttachmentQuestionView(question: q, label: label, ids: AnswerCodec.toBlobIds(value), enabled: enabled, photos: photos,
                                       stored: FormReadout.fileNames(value, [:])) { ids, facts in
                    controller.setBlobs(q.id, ids: ids, facts: facts)
                }
            } else {
                WebOnlyRow(label: label, required: required)
            }
        default:
            WebOnlyRow(label: label, required: required)
        }
    }
}

struct WebOnlyRow: View {
    let label: String
    let required: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            Text("form_web_only").font(FieldFont.secondary).foregroundStyle(Contour.muted)
            if required {
                Text("form_web_required").font(FieldFont.caption).foregroundStyle(Contour.danger)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

struct ReadOnlyValueView: View {
    let label: String
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            Text(verbatim: text.isEmpty ? "-" : text).font(FieldFont.body).foregroundStyle(Contour.ink)
        }
        .accessibilityElement(children: .combine)
    }
}

struct TextQuestionView: View {
    let question: FormQuestion
    let path: String
    let label: String
    let stored: String
    /// Text as typed, so "1." survives until it is a number.
    let raw: String?
    let enabled: Bool
    let onText: (String) -> Void

    var body: some View {
        let text = Binding<String>(get: { raw ?? stored }, set: { onText($0) })
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            if question.kind == .multiline {
                TextEditor(text: text)
                    .scrollContentBackground(.hidden)
                    .background(Contour.surface1, in: RoundedRectangle(cornerRadius: Radius.md))
                    .foregroundStyle(Contour.ink)
                    .frame(minHeight: 96)
                    .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(Contour.muted.opacity(0.4)))
                    .disabled(!enabled)
                    .accessibilityIdentifier("form.q.\(path)")
            } else if let steps = Self.stepRange(question) {
                // A small whole-number range gets minus and plus buttons beside the box: a thumb or a glove can hit 56 pt,
                // and no keyboard has to open. The box stays, so a value can still be typed.
                HStack(spacing: Spacing.s8) {
                    stepButton("−", label: "form_decrease", id: "dec") { text.wrappedValue = Self.stepped(text.wrappedValue, by: -1, in: steps) }
                    field(text)
                    stepButton("+", label: "form_increase", id: "inc") { text.wrappedValue = Self.stepped(text.wrappedValue, by: 1, in: steps) }
                }
            } else {
                field(text)
            }
        }
    }

    private func field(_ text: Binding<String>) -> some View {
        TextField(question.placeholder ?? "", text: text)
            .textFieldStyle(.roundedBorder)
            .keyboardType(Self.keyboard(question.kind))
            .textInputAutocapitalization(question.kind == .text ? .sentences : .never)
            .autocorrectionDisabled(question.kind != .text)
            .disabled(!enabled)
            .accessibilityIdentifier("form.q.\(path)")
    }

    private func stepButton(_ glyph: String, label: LocalizedStringKey, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(verbatim: glyph).font(FieldFont.title)
                .frame(width: Spacing.fab, height: Spacing.fab)
                .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(Contour.muted.opacity(0.4)))
        }
        .buttonStyle(.plain)
        .foregroundStyle(Contour.accent)
        .disabled(!enabled)
        .accessibilityLabel(Text(label))
        .accessibilityIdentifier("form.stepper.\(id).\(path)")
    }

    /// The whole numbers a stepper walks: an integer question with both bounds, up to 100 steps apart.
    static func stepRange(_ q: FormQuestion) -> ClosedRange<Int>? {
        guard q.kind == .integer, let lo = q.min, let hi = q.max, hi - lo >= 1, hi - lo <= 100 else { return nil }
        return Int(lo)...Int(hi)
    }

    /// One step from what is typed. Nothing typed starts at an end of the range; a typed value stays inside it.
    static func stepped(_ text: String, by delta: Int, in range: ClosedRange<Int>) -> String {
        guard let current = Int(text.trimmingCharacters(in: .whitespaces)) else {
            return String(delta > 0 ? range.lowerBound : range.upperBound)
        }
        return String(Swift.min(Swift.max(current + delta, range.lowerBound), range.upperBound))
    }

    static func keyboard(_ kind: QuestionKind) -> UIKeyboardType {
        switch kind {
        case .email: return .emailAddress
        case .url: return .URL
        case .phone: return .phonePad
        // numberPad and decimalPad have no minus key, and decimalPad offers only a comma in some languages.
        case .integer, .number: return .numbersAndPunctuation
        default: return .default
        }
    }
}

struct BooleanQuestionView: View {
    let label: String
    let value: Bool?
    let enabled: Bool
    let onChange: (Bool?) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            HStack(spacing: Spacing.s8) {
                choice("form_yes", on: value == true) { onChange(true) }
                choice("form_no", on: value == false) { onChange(false) }
                if value != nil { Button("form_clear") { onChange(nil) } }
            }
            .disabled(!enabled)
        }
    }

    private func choice(_ key: LocalizedStringKey, on: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) { Text(key).frame(minWidth: 56) }
            .buttonStyle(.bordered)
            .tint(on ? Contour.info : Contour.muted)
            .accessibilityAddTraits(on ? .isSelected : [])
    }
}

struct SelectOneView: View {
    let question: FormQuestion
    let path: String
    let label: String
    let selected: String
    let enabled: Bool
    let onChange: (String?) -> Void
    @State private var picking = false

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            if question.dropdown {
                Button { picking = true } label: {
                    HStack {
                        Text(verbatim: shownLabel).foregroundStyle(selected.isEmpty ? Contour.muted : Contour.ink)
                        Spacer()
                        Image(systemName: "chevron.up.chevron.down").foregroundStyle(Contour.muted).accessibilityHidden(true)
                    }
                    .padding(Spacing.s12)
                    .frame(minHeight: Spacing.fab)
                    .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(Contour.muted.opacity(0.4)))
                }
                .buttonStyle(.plain)
                .disabled(!enabled)
                .accessibilityIdentifier("form.dropdown.\(path)")
                .sheet(isPresented: $picking) {
                    ChoicePickerSheet(title: label, choices: question.choices, selected: selected, id: path) { value in
                        picking = false
                        onChange(value)
                    }
                    .presentationDetents([.medium, .large])
                }
                if !selected.isEmpty && enabled { Button("form_clear") { onChange(nil) } }
            } else {
                ForEach(question.choices, id: \.value) { c in
                    Button { onChange(selected == c.value ? nil : c.value) } label: {
                        HStack {
                            Image(systemName: selected == c.value ? "largecircle.fill.circle" : "circle")
                                .foregroundStyle(selected == c.value ? Contour.info : Contour.muted).accessibilityHidden(true)
                            Text(verbatim: c.label).foregroundStyle(Contour.ink)
                            Spacer()
                        }
                        .frame(minHeight: 44)
                    }
                    .buttonStyle(.plain)
                    .disabled(!enabled)
                    .accessibilityAddTraits(selected == c.value ? .isSelected : [])
                }
            }
        }
    }

    private var shownLabel: String {
        question.choices.first(where: { $0.value == selected })?.label ?? String(localized: "form_choose")
    }
}

/// The list of a dropdown question as a sheet of tall rows (a small menu is hard to hit with gloves), with a search box
/// when the list is long (Android `ChoicePicker`).
struct ChoicePickerSheet: View {
    let title: String
    let choices: [FormChoice]
    let selected: String
    let id: String
    let onPick: (String) -> Void
    @State private var query = ""

    /// A search box shows above this many choices.
    static let searchAbove = 7

    static func filtered(_ choices: [FormChoice], query: String) -> [FormChoice] {
        let q = query.trimmingCharacters(in: .whitespaces)
        return q.isEmpty ? choices : choices.filter { $0.label.range(of: q, options: [.caseInsensitive, .diacriticInsensitive]) != nil }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s8) {
            Text(verbatim: title).font(FieldFont.label).foregroundStyle(Contour.ink)
            if choices.count > Self.searchAbove {
                TextField(String(localized: "form_search"), text: $query)
                    .textFieldStyle(.roundedBorder)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("form.picker.search.\(id)")
            }
            ScrollView {
                // Lazy, so a list of a thousand places costs only the rows on screen. Keyed by position: an author can repeat a value.
                LazyVStack(alignment: .leading, spacing: 0) {
                    let shown = Self.filtered(choices, query: query)
                    ForEach(Array(shown.enumerated()), id: \.offset) { _, c in
                        Button { onPick(c.value) } label: {
                            HStack {
                                Image(systemName: c.value == selected ? "largecircle.fill.circle" : "circle")
                                    .foregroundStyle(c.value == selected ? Contour.info : Contour.muted).accessibilityHidden(true)
                                Text(verbatim: c.label).foregroundStyle(Contour.ink)
                                Spacer()
                            }
                            .frame(minHeight: 52)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(c.value == selected ? .isSelected : [])
                        .accessibilityIdentifier("form.choice.\(id).\(c.value)")
                    }
                }
            }
        }
        .padding(Spacing.gutter)
        .background(Contour.surface0)
    }
}

struct SelectManyView: View {
    let question: FormQuestion
    let label: String
    let selected: [String]
    let enabled: Bool
    let onChange: ([String]) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            ForEach(question.choices, id: \.value) { c in
                let on = selected.contains(c.value)
                Button { onChange(toggled(c.value)) } label: {
                    HStack {
                        Image(systemName: on ? "checkmark.square.fill" : "square")
                            .foregroundStyle(on ? Contour.info : Contour.muted).accessibilityHidden(true)
                        Text(verbatim: c.label).foregroundStyle(Contour.ink)
                        Spacer()
                    }
                    .frame(minHeight: 44)
                }
                .buttonStyle(.plain)
                .disabled(!enabled)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
    }

    /// The choices in the author's order, with `value` flipped.
    private func toggled(_ value: String) -> [String] {
        let next: Set<String> = selected.contains(value) ? Set(selected).subtracting([value]) : Set(selected).union([value])
        return question.choices.map { $0.value }.filter { next.contains($0) }
    }
}

struct DateTimeView: View {
    let kind: QuestionKind
    let label: String
    let stored: String
    let enabled: Bool
    let onChange: (JSONValue?) -> Void

    private static let posix = Locale(identifier: "en_US_POSIX")

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            if stored.isEmpty {
                Button(action: { set(Date()) }) { Text(kind == .time ? "form_pick_time" : "form_pick_date") }
                    .buttonStyle(.bordered)
                    .disabled(!enabled)
            } else {
                HStack {
                    DatePicker("", selection: Binding(get: { date ?? Date() }, set: { set($0) }), displayedComponents: components)
                        .labelsHidden()
                        .disabled(!enabled)
                    Spacer()
                    Button("form_clear") { onChange(nil) }.disabled(!enabled)
                }
            }
        }
    }

    private var components: DatePickerComponents {
        switch kind {
        case .date: return .date
        case .time: return .hourAndMinute
        default: return [.date, .hourAndMinute]
        }
    }

    private var format: String {
        switch kind {
        case .date: return "yyyy-MM-dd"
        case .time: return "HH:mm"
        // The local wall-clock time with this device's UTC offset, so the answer names one moment.
        default: return "yyyy-MM-dd'T'HH:mm:00xxx"
        }
    }

    private var formatter: DateFormatter {
        let f = DateFormatter()
        f.locale = Self.posix
        f.calendar = Calendar(identifier: .gregorian)
        f.timeZone = .current
        f.dateFormat = format
        return f
    }

    private var date: Date? {
        guard kind == .dateTime else { return formatter.date(from: stored) }
        // An offset value (what this app writes), then a value with no offset (an older answer,
        // read as local wall-clock), then a bare day (a day stored before the field had a time:
        // that day at 00:00).
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime]
        if let d = iso.date(from: stored) { return d }
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = iso.date(from: stored) { return d }
        for pattern in ["yyyy-MM-dd'T'HH:mm", "yyyy-MM-dd"] {
            let f = DateFormatter()
            f.locale = Self.posix
            f.calendar = Calendar(identifier: .gregorian)
            f.timeZone = .current
            f.dateFormat = pattern
            if let d = f.date(from: stored) { return d }
        }
        return nil
    }

    /// A date or time as local text; a date and time as local wall-clock text with this device's offset.
    private func set(_ d: Date) {
        onChange(.string(formatter.string(from: d)))
    }
}

struct GeopointView: View {
    let label: String
    let value: JSONValue?
    let enabled: Bool
    let currentLocation: () -> (lat: Double, lng: Double)?
    var pickOnMap: (() -> Void)?
    let onChange: (JSONValue?) -> Void
    @State private var latText = ""
    @State private var lngText = ""
    @State private var noFix = false

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s8) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            HStack(spacing: Spacing.s8) {
                field("form_latitude", $latText)
                field("form_longitude", $lngText)
            }
            Button("form_use_location") {
                if let fix = currentLocation() {
                    noFix = false
                    latText = String(fix.lat)
                    lngText = String(fix.lng)
                    commit()
                } else {
                    noFix = true
                }
            }
            .buttonStyle(.bordered)
            .disabled(!enabled)
            if let pickOnMap {
                Button("form_pick_on_map") { pickOnMap() }
                    .buttonStyle(.bordered)
                    .disabled(!enabled)
                    .accessibilityIdentifier("form.geo.map")
            }
            if noFix { Text("form_no_fix").font(FieldFont.caption).foregroundStyle(Contour.muted) }
        }
        .onAppear { follow(value) }
        // An answer changed from outside (a calculation, a removed entry shifting the rows): show it.
        .onChange(of: value) { follow($0) }
    }

    /// Show `value` unless the boxes already hold it, so typing "1." is not rewritten under the cursor.
    private func follow(_ value: JSONValue?) {
        if AnswerCodec.geopoint(latText: latText, lngText: lngText) == value { return }
        let t = AnswerCodec.geopointText(value)
        latText = t.lat
        lngText = t.lng
    }

    /// The answer is written only from the person's own edits, never from the boxes appearing.
    private func field(_ title: LocalizedStringKey, _ text: Binding<String>) -> some View {
        let edited = Binding<String>(get: { text.wrappedValue }, set: { text.wrappedValue = $0; commit() })
        return TextField(title, text: edited)
            .textFieldStyle(.roundedBorder)
            .keyboardType(.numbersAndPunctuation)
            .disabled(!enabled)
    }

    private func commit() {
        onChange(AnswerCodec.geopoint(latText: latText, lngText: lngText))
    }
}
