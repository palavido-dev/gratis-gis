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
        VStack(alignment: .leading, spacing: Spacing.s8) {
            control
            storedFiles
        }
    }

    /// What the record already holds for a file question, from before this edit: listed by name, each removable. A
    /// signature drawn again replaces the old one, so the old one is no longer listed (Android `publishStored`).
    /// Whether this is a file question the session keeps files for: at the top, or inside an entry of a repeating group.
    private var fileQuestion: Bool {
        controller.session.blobIds.contains(question.id) || (host.photos != nil && controller.session.entryBlobQuestionIds.contains(question.id) && path.contains("["))
    }

    /// What the question's files are stored under: its id, or for an answer inside an entry the path it was taken at.
    private var fileKey: String { path }

    @ViewBuilder private var storedFiles: some View {
        let q = question
        let value = scope[q.id]
        let enabled = state?.readOnly != true
        if [.photo, .signature, .audio, .video, .file].contains(q.kind), fileQuestion,
           !(q.kind == .signature && !AnswerCodec.toBlobIds(value).isEmpty) {
            let names = FormReadout.fileNames(value, [:], String(localized: "form_stored_unnamed"))
            if !names.isEmpty {
                StoredFilesView(path: path, names: names, enabled: enabled) { controller.removeStored(path, at: $0) }
            }
        }
    }

    @ViewBuilder private var control: some View {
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
        case .ranking:
            RankingQuestionView(question: q, path: path, label: label, stored: AnswerCodec.toChoices(value), enabled: enabled) {
                controller.answer(path, AnswerCodec.fromChoices($0))
            }
        case .matrixSingle:
            MatrixSingleView(question: q, path: path, label: label, stored: AnswerCodec.toRows(value), enabled: enabled,
                             showMissing: controller.snapshot.errors[path] != nil) {
                controller.answer(path, AnswerCodec.fromRows($0))
            }
        case .matrixRating:
            MatrixRatingView(question: q, path: path, label: label, stored: AnswerCodec.toRows(value), enabled: enabled,
                             showMissing: controller.snapshot.errors[path] != nil) {
                controller.answer(path, AnswerCodec.fromRows($0))
            }
        case .matrixMulti:
            MatrixMultiView(question: q, path: path, label: label, stored: AnswerCodec.toRows(value), enabled: enabled) {
                controller.answer(path, AnswerCodec.fromRows($0))
            }
        case .matrixDropdown:
            MatrixDropdownView(question: q, path: path, label: label, stored: AnswerCodec.toRows(value), enabled: enabled) {
                controller.answer(path, AnswerCodec.fromRows($0))
            }
        case .imageChoice:
            ImageChoiceView(question: q, path: path, label: label, stored: value, enabled: enabled) {
                controller.answer(path, $0)
            }
        case .imageDisplay:
            ImageDisplayView(question: q, path: path)
        case .imageHotspot:
            ImageHotspotView(question: q, path: path, label: label, stored: value, enabled: enabled) {
                controller.answer(path, $0)
            }
        case .sketch:
            SketchQuestionView(question: q, path: path, label: label, stored: value, enabled: enabled,
                               recordChars: SketchBudget.inlinePictureChars(.object(controller.snapshot.response))) {
                controller.answer(path, $0)
            }
        case .date, .time, .dateTime:
            DateTimeView(kind: q.kind, path: path, label: label, stored: AnswerCodec.toText(value), enabled: enabled) {
                controller.answer(path, $0)
            }
        case .geopoint:
            // A question the author set to GPS or typed coordinates only has no map pick.
            let pick: (() -> Void)? = q.capture == "gps" || q.capture == "manual" ? nil : host.pickOnMap.map { open in { open(path) } }
            GeopointView(label: label, value: value, enabled: enabled, currentLocation: host.currentLocation, pickOnMap: pick) {
                controller.answer(path, $0)
            }
            .id(path)
        case .geotrace, .geoshape, .areaBuffer, .route:
            ShapeQuestionView(question: q, path: path, label: label, value: value, enabled: enabled,
                              summary: q.kind == .route ? RouteAnswer.describe(value) : q.kind == .areaBuffer ? BufferAnswer.describe(value) : ShapeAnswer.describe(type: q.type, answer: value), draftKept: host.shapeDraftKept(path),
                              draw: host.drawShape.map { open in { open(path) } }) {
                controller.answer(path, $0)
            }
        case .pickFeature:
            PickFeatureQuestionView(path: path, label: label, value: value, enabled: enabled, describe: host.describePick,
                                    choose: host.drawShape.map { open in { open(path) } }) {
                controller.answer(path, $0)
            }
        case .acknowledge:
            AcknowledgeQuestionView(question: q, path: path, label: label, checked: AnswerCodec.toAcknowledged(value),
                                    at: AnswerCodec.acknowledgedAt(value), enabled: enabled) { checked, body, agree in
                controller.answer(path, AnswerCodec.acknowledge(checked, body: body, agreeLabel: agree))
            }
        case .name, .address:
            PartsQuestionView(question: q, path: path, label: label, value: AnswerCodec.toParts(value), enabled: enabled) {
                controller.answer(path, AnswerCodec.fromParts($0))
            }
            .id(path)
        case .slider:
            SliderQuestionView(question: q, path: path, label: label, value: AnswerCodec.toNumber(value), enabled: enabled) {
                controller.answer(path, AnswerCodec.fromNumber($0))
            }
            .id(path)
        case .rating:
            RatingQuestionView(question: q, path: path, label: label, value: AnswerCodec.toNumber(value), enabled: enabled) {
                controller.answer(path, AnswerCodec.fromNumber($0))
            }
        case .likert, .nps:
            ScaleQuestionView(question: q, path: path, label: label, value: AnswerCodec.toNumber(value), enabled: enabled) {
                controller.answer(path, AnswerCodec.fromNumber($0))
            }
        case .barcode:
            // The code can be typed, or scanned with the camera.
            BarcodeQuestionView(question: q, label: label, stored: AnswerCodec.toText(value),
                                raw: controller.snapshot.raw[path], enabled: enabled, path: path) { text in
                controller.answer(path, AnswerCodec.fromText(.text, text), raw: text)
            }
            .id(path)
        case .photo where host.photos != nil && fileQuestion:
            if let photos = host.photos {
                PhotoQuestionView(label: label, ids: AnswerCodec.toBlobIds(value), enabled: enabled, photos: photos, questionKey: fileKey, maxCount: q.maxCount,
                                  stored: AnswerCodec.storedCount(value), path: path) { ids, facts in
                    controller.setBlobs(path, ids: ids, facts: facts)
                }
            }
        case .signature, .audio, .video, .file:
            if let photos = host.photos, fileQuestion {
                AttachmentQuestionView(question: q, label: label, ids: AnswerCodec.toBlobIds(value), enabled: enabled, photos: photos,
                                       fileKey: fileKey, storedCount: AnswerCodec.storedCount(value), path: path,
                                       response: { controller.snapshot.response },
                                       entryIds: { controller.snapshot.entryIds },
                                       entryLineage: { controller.snapshot.entryLineage }) { ids, facts in
                    controller.setBlobs(path, ids: ids, facts: facts)
                }
            } else {
                WebOnlyRow(label: label, required: required)
            }
        default:
            // A choice question with no choices is missing its pick list (not downloaded, and not fetched when the form opened).
            WebOnlyRow(label: label, required: required, listMissing: q.type == "select-one" || q.type == "select-many" || q.type == "ranking")
        }
    }
}

struct WebOnlyRow: View {
    let label: String
    let required: Bool
    var listMissing = false

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            Text(LocalizedStringKey(listMissing ? "form_list_missing" : "form_web_only")).font(FieldFont.secondary).foregroundStyle(Contour.muted)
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

/// A date, time or date-and-time question: a button for the day and a button for the time, each opening its own picker.
/// Nothing is stored until a pick is made (Android `DateTimeQuestion`), and each button says which question it is for.
struct DateTimeView: View {
    let kind: QuestionKind
    let path: String
    let label: String
    let stored: String
    let enabled: Bool
    let onChange: (JSONValue?) -> Void
    @State private var picking: Piece?

    enum Piece: String, Identifiable {
        case date, time
        var id: String { rawValue }
    }

    var body: some View {
        let parts = DateTimeAnswer.parts(kind: kind, stored: stored)
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            HStack(spacing: Spacing.s8) {
                if kind != .time {
                    let shown = parts.date.isEmpty ? String(localized: "form_pick_date") : parts.date
                    Button { picking = .date } label: { Text(verbatim: shown).frame(maxWidth: .infinity, minHeight: Spacing.touchTarget) }
                        .buttonStyle(.bordered)
                        .disabled(!enabled)
                        .accessibilityLabel(String(format: String(localized: "form_date_a11y"), label, shown))
                        .accessibilityIdentifier("form.date.\(path)")
                }
                if kind != .date {
                    let shown = parts.time.isEmpty ? String(localized: "form_pick_time") : parts.time
                    Button { picking = .time } label: { Text(verbatim: shown).frame(maxWidth: .infinity, minHeight: Spacing.touchTarget) }
                        .buttonStyle(.bordered)
                        .disabled(!enabled)
                        .accessibilityLabel(String(format: String(localized: "form_time_a11y"), label, shown))
                        .accessibilityIdentifier("form.time.\(path)")
                }
            }
            // Under the row, like Yes and No, so the buttons keep their size and place.
            if !stored.isEmpty && enabled {
                Button("form_clear") { onChange(nil) }
                    .accessibilityIdentifier("form.clear.\(path)")
            }
        }
        .sheet(item: $picking) { piece in
            DateTimePickSheet(time: piece == .time, start: DateTimeAnswer.moment(kind: kind, stored: stored)) { picked in
                picking = nil
                guard let picked else { return }
                onChange(.string(piece == .date
                    ? DateTimeAnswer.afterDate(kind: kind, picked: picked, stored: stored)
                    : DateTimeAnswer.afterTime(kind: kind, picked: picked, stored: stored, today: Date())))
            }
            .presentationDetents([.medium])
        }
    }
}

/// The picker for one piece of a date or time question. It starts on the answer, else on now, and hands back nothing
/// unless Done is tapped.
private struct DateTimePickSheet: View {
    let time: Bool
    let start: Date?
    let finish: (Date?) -> Void
    @State private var chosen: Date

    init(time: Bool, start: Date?, finish: @escaping (Date?) -> Void) {
        self.time = time
        self.start = start
        self.finish = finish
        _chosen = State(initialValue: start ?? Date())
    }

    var body: some View {
        VStack(spacing: Spacing.s8) {
            HStack {
                Button("dialog_cancel") { finish(nil) }.accessibilityIdentifier("form.pick.cancel")
                Spacer()
                Button("camera_done") { finish(chosen) }.fontWeight(.semibold).accessibilityIdentifier("form.pick.done")
            }
            .padding(.horizontal, Spacing.s16).padding(.top, Spacing.s16)
            if time {
                DatePicker("", selection: $chosen, displayedComponents: .hourAndMinute).datePickerStyle(.wheel).labelsHidden()
            } else {
                DatePicker("", selection: $chosen, displayedComponents: .date).datePickerStyle(.graphical).labelsHidden()
                    .padding(.horizontal, Spacing.s8)
            }
            Spacer(minLength: 0)
        }
        .background(Contour.surface1.ignoresSafeArea())
    }
}

/// A path or an area: what has been drawn ("12 points, 124 m"), and a button that opens the map to draw or change it. An
/// answer this phone cannot give back whole (a shape with a hole, or a path where an area is asked) is only shown, as it is.
struct ShapeQuestionView: View {
    let question: FormQuestion
    let path: String
    let label: String
    let value: JSONValue?
    let enabled: Bool
    let summary: String?
    let draftKept: Bool
    var draw: (() -> Void)?
    let onChange: (JSONValue?) -> Void

    private var area: Bool { question.type == "geoshape" }
    private var buffer: Bool { question.type == "area-buffer" }
    private var route: Bool { question.type == "route" }
    private var has: Bool { if let value, value != .null { return true } else { return false } }

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s8) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            Group {
                if has, let summary { Text(verbatim: summary) }
                else if has { Text("form_shape_unreadable") }
                else { Text(route ? "form_route_none" : buffer ? "form_buffer_none" : area ? "form_area_none" : "form_path_none") }
            }
            .font(FieldFont.body).foregroundStyle(Contour.ink)
            .accessibilityIdentifier("form.shape.summary.\(path)")
            if let draw, enabled {
                HStack(spacing: Spacing.s8) {
                    Button { draw() } label: { Text(buttonTitle) }
                        .buttonStyle(.bordered)
                        .accessibilityIdentifier("form.shape.draw.\(path)")
                    if has {
                        Button("form_shape_clear") { onChange(nil) }
                            .buttonStyle(.bordered)
                            .accessibilityIdentifier("form.shape.clear.\(path)")
                    }
                }
            }
        }
    }

    private var buttonTitle: LocalizedStringKey {
        if draftKept { return "form_shape_continue" }
        if has { return route ? "form_route_change" : buffer ? "form_buffer_change" : area ? "form_area_change" : "form_path_change" }
        return route ? "form_route_draw" : buffer ? "form_buffer_draw" : area ? "form_area_draw" : "form_path_draw"
    }
}

/// A feature of another layer: its name (looked up now, with this person's own access) and a button that opens the list to
/// choose or change it. A feature this person cannot read, or one that was deleted, is said to be not available.
struct PickFeatureQuestionView: View {
    let path: String
    let label: String
    let value: JSONValue?
    let enabled: Bool
    let describe: (JSONValue?) async -> String?
    var choose: (() -> Void)?
    let onChange: (JSONValue?) -> Void
    @State private var name: String?
    @State private var looked = false

    private var has: Bool { PickAnswer.read(value) != nil }

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s8) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            Group {
                if !has { Text("form_pick_none") }
                else if let name { Text(verbatim: name) }
                else if looked { Text("form_pick_gone") }
                else { Text(verbatim: "\u{2026}") }
            }
            .font(FieldFont.body).foregroundStyle(Contour.ink)
            .accessibilityIdentifier("form.pick.summary.\(path)")
            if let choose, enabled {
                HStack(spacing: Spacing.s8) {
                    Button { choose() } label: { Text(has ? "form_pick_change" : "form_pick_choose") }
                        .buttonStyle(.bordered)
                        .accessibilityIdentifier("form.pick.choose.\(path)")
                    if has {
                        Button("form_shape_clear") { onChange(nil) }
                            .buttonStyle(.bordered)
                            .accessibilityIdentifier("form.pick.clear.\(path)")
                    }
                }
            }
        }
        .task(id: value) {
            looked = false
            name = has ? await describe(value) : nil
            looked = true
        }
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
