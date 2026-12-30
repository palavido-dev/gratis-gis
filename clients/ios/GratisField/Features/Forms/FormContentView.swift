// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// What a question control may call that the form itself cannot do. Plain closures, so the forms code never
/// depends on the camera, the database or the location lane: the host wires each one.
struct FormHost {
    /// The receiver's latest position as latitude and longitude, or nil with no fix.
    var currentLocation: () -> (lat: Double, lng: Double)? = { nil }
    /// A location question's Pick on map: the host opens a map and answers the question. Nil where it cannot.
    var pickOnMap: ((_ questionPath: String) -> Void)?
    /// A path or area question's Draw: the host opens a map to draw it on and answers the question. Nil where it cannot.
    var drawShape: ((_ questionPath: String) -> Void)?
    /// The required pick-a-feature questions whose layer is neither on this phone nor reachable now, named at the top.
    var pickMissing: [String] = []
    /// The name of the feature a pick-a-feature answer points to, or nil when this person cannot read it (or it is gone).
    var describePick: (_ answer: JSONValue?) async -> String? = { _ in nil }
    /// True while a drawing of this question is kept unfinished, so the button says it will be continued.
    var shapeDraftKept: (_ questionPath: String) -> Bool = { _ in false }
    /// Where this form's photos are made and kept; nil where the host cannot take them (the question is a web row).
    var photos: PhotoSupport?
    /// The record's own photos (the layer's attachments), apart from any photo question; nil where the layer takes none.
    var attachments: LayerAttachments?
}

/// A photo or file the record already has on the portal, shown in the edit form with a Delete.
struct ExistingAttachment: Identifiable, Equatable {
    let id: String
    let name: String
    var mime = ""
}

/// What the portal holds for an edited record: how many, and the ones that can be deleted here.
struct ExistingAttachments: Equatable {
    var count: Int
    var items: [ExistingAttachment] = []
}

extension ExistingAttachments {
    /// What the form lists from the portal's answer: not the ones already deleted here and waiting to be sent, and not a
    /// form photo answer (it has its own question; `answerTails` are the storage tails of those). The count is everything
    /// the portal still holds for the record itself, apart from the waiting deletes and the form's photo answers.
    static func from(_ list: [AttachmentSummary], hidden: Set<String>, answerTails: Set<String>) -> ExistingAttachments {
        let shown = list.filter { !hidden.contains($0.id) }
        let items = shown
            .filter { a in a.storageUrl.map { !answerTails.contains(FeaturePhotos.storageTail($0)) } ?? true }
            .map { ExistingAttachment(id: $0.id, name: $0.fileName, mime: $0.mime ?? "image/jpeg") }
        return ExistingAttachments(count: items.count, items: items)
    }
}

/// The photos kept for the record itself, on a layer that takes attachments. They are held on the phone with the
/// record's id and sent once the record is on the portal.
@MainActor
final class LayerAttachments: ObservableObject {
    @Published var ids: [String]
    /// How many attachments the portal already holds for an edited record; nil when not asked or not answered.
    @Published var existing: Int?
    /// The ones of those that can be deleted here; empty offline and for a new record.
    @Published var existingItems: [ExistingAttachment] = []
    /// Delete one of `existingItems` once the person confirmed: it leaves the list now and is sent when the phone is online.
    var deleteExisting: ((ExistingAttachment) async -> Void)?
    /// Why the last delete did not go through.
    @Published var message: String?
    let photos: PhotoSupport
    /// False when the layer refuses attachments: photos already held (from a draft) still show, none can be added.
    let canAdd: Bool

    init(photos: PhotoSupport, ids: [String], canAdd: Bool) {
        self.photos = photos
        self.ids = ids
        self.canAdd = canAdd
    }
}

/// "Photos" at the end of a form whose layer takes attachments and that has no photo question of its own. A form with one
/// adds photos there, so this then only lists, and lets the person delete, the photos the record already has.
struct AttachmentsSection: View {
    @ObservedObject var model: LayerAttachments
    @State private var asking: ExistingAttachment?

    var body: some View {
        if model.canAdd || !model.ids.isEmpty || !model.existingItems.isEmpty {
          VStack(alignment: .leading, spacing: Spacing.s8) {
            if !model.canAdd {
                // The form's photo question takes new photos; these are the record's own, kept apart from it.
                Text("form_attachments_other").font(FieldFont.label).foregroundStyle(Contour.ink)
            } else if let n = model.existing, n > 0 {
                Text(verbatim: String(format: String(localized: "form_attachments_existing"), n)).font(FieldFont.secondary)
                    .foregroundStyle(Contour.muted).accessibilityIdentifier("form.attachments.existing")
            }
            if model.deleteExisting != nil {
                ForEach(model.existingItems) { item in
                    HStack {
                        Text(verbatim: item.name).font(FieldFont.body).foregroundStyle(Contour.ink).lineLimit(1)
                        Spacer(minLength: Spacing.s8)
                        Button { asking = item } label: {
                            Text("form_attachment_delete").font(FieldFont.body).foregroundStyle(Contour.danger)
                                .frame(minHeight: Spacing.touchTarget)
                        }
                        .accessibilityIdentifier("form.attachments.existing.delete.\(item.id)")
                    }
                }
            }
            if let message = model.message {
                Text(verbatim: message).font(FieldFont.caption).foregroundStyle(Contour.danger)
            }
            // Nothing to add and nothing held: the photos on the portal are listed above, and the form's own photo question takes new ones.
            if model.canAdd || !model.ids.isEmpty {
                PhotoQuestionView(label: model.canAdd ? String(localized: "form_photos_section") : "", ids: model.ids, enabled: model.canAdd, canRemove: true, photos: model.photos,
                                  questionKey: PhotoSupport.attachmentsKey, maxCount: nil,
                                  emptyKey: (model.existing ?? 0) > 0 ? "form_attachments_none_new" : "form_no_photos") { ids, _ in model.ids = ids }
                    .accessibilityIdentifier("form.attachments")
            }
          }
          .alert(Text("form_attachment_delete_title"), isPresented: Binding(get: { asking != nil }, set: { if !$0 { asking = nil } }),
                 presenting: asking) { item in
              Button(String(localized: "form_attachment_delete"), role: .destructive) {
                  asking = nil
                  Task { await model.deleteExisting?(item) }
              }
              .accessibilityIdentifier("form.attachments.existing.delete.confirm")
              Button(String(localized: "form_discard_keep"), role: .cancel) { asking = nil }
          } message: { item in
              Text(verbatim: String(format: String(localized: "form_attachment_delete_body"), item.name))
          }
        }
    }
}

/// The questions of a form, driven only by the engine's results in the controller's snapshot: visible, required
/// and read-only come from `form.state`, messages from `form.validate`. The caller owns scrolling.
struct FormContentView: View {
    let questions: [FormQuestion]
    @ObservedObject var controller: FormController
    var host = FormHost()

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s16) {
            ForEach(questions, id: \.id) { q in
                QuestionRow(question: q, controller: controller, host: host, prefix: "", scope: controller.snapshot.response)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct VoiceHintsKey: EnvironmentKey { static let defaultValue = VoiceHints.none }
extension EnvironmentValues {
    /// What voice is doing to the open form, for the questions to light up (Android's `VoiceHints`).
    var voiceHints: VoiceHints {
        get { self[VoiceHintsKey.self] }
        set { self[VoiceHintsKey.self] = newValue }
    }
}

/// While voice listens every question gets the same padding and a border (clear unless lit), so lighting one never
/// shifts the layout. The question just set is tinted with a "just set" badge on its top border; the next one to
/// answer is outlined with a dashed line and a "Next question" badge, read first by VoiceOver.
private struct VoiceQuestionFrame<Content: View>: View {
    let path: String
    let hints: VoiceHints
    @ViewBuilder let content: Content

    var body: some View {
        let lit = hints.lit == path
        let next = !lit && hints.next == path
        content
            .padding(Spacing.s8)
            .background(lit ? Contour.accent.opacity(0.14) : Color.clear, in: RoundedRectangle(cornerRadius: Radius.md))
            .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(lit ? Contour.accent : Color.clear, lineWidth: 2))
            .overlay(
                RoundedRectangle(cornerRadius: Radius.md)
                    .stroke(Contour.muted, style: StrokeStyle(lineWidth: 2, dash: [7, 5]))
                    .opacity(next ? 1 : 0)
            )
            .overlay(alignment: .topTrailing) {
                if lit || next {
                    Text(LocalizedStringKey(lit ? "voice_just_set" : "voice_next_question"))
                        .font(FieldFont.caption)
                        .foregroundStyle(lit ? Color.white : Contour.ink)
                        .padding(.horizontal, Spacing.s8).padding(.vertical, 2)
                        .background(lit ? Contour.accent : Contour.surface0, in: RoundedRectangle(cornerRadius: Radius.sm))
                        .overlay(RoundedRectangle(cornerRadius: Radius.sm).stroke(lit ? Contour.accent : Contour.muted, lineWidth: 1))
                        .padding(.trailing, Spacing.s12)
                        .offset(y: -10)
                        .accessibilityIdentifier(lit ? "form.voice.justset" : "form.voice.next")
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilitySortPriority(next ? 1 : 0)
            .id(path)
    }
}

private struct QuestionRow: View {
    @Environment(\.voiceHints) private var hints
    let question: FormQuestion
    @ObservedObject var controller: FormController
    let host: FormHost
    /// `group[1].` inside a repeating group's entry, else empty.
    let prefix: String
    /// The object this question's answer lives in: the response, or the entry.
    let scope: JSONObject

    var body: some View {
        let q = question
        let path = prefix + q.id
        let state = controller.snapshot.states[path]
        if q.kind == .skipped || q.kind == .page || state?.visible == false {
            EmptyView()
        } else {
            switch q.kind {
            case .group:
                VStack(alignment: .leading, spacing: Spacing.s16) {
                    Text(verbatim: q.label).font(FieldFont.title).foregroundStyle(Contour.ink)
                    ForEach(q.children, id: \.id) { child in
                        QuestionRow(question: child, controller: controller, host: host, prefix: prefix, scope: scope)
                    }
                }
            case .repeatGroup:
                RepeatGroupView(question: q, path: path, controller: controller, host: host, scope: scope)
            case .divider:
                Divider().padding(.vertical, Spacing.s4)
            case .note:
                VStack(alignment: .leading, spacing: Spacing.s4) {
                    Text(verbatim: q.label).font(FieldFont.body).foregroundStyle(Contour.ink)
                    if let hint = q.hint { Text(verbatim: hint).font(FieldFont.caption).foregroundStyle(Contour.muted) }
                }
            default:
                if hints.on {
                    VoiceQuestionFrame(path: path, hints: hints) { plain(q, path, state) }
                } else {
                    plain(q, path, state)
                }
            }
        }
    }

    private func plain(_ q: FormQuestion, _ path: String, _ state: QuestionState?) -> some View {
        VStack(alignment: .leading, spacing: Spacing.s8) {
            QuestionBody(question: q, path: path, scope: scope, state: state, controller: controller, host: host)
            if let hint = q.hint { Text(verbatim: hint).font(FieldFont.caption).foregroundStyle(Contour.muted) }
            if let error = controller.snapshot.errors[path] {
                Text(verbatim: error).font(FieldFont.caption).foregroundStyle(Contour.danger)
                    .accessibilityIdentifier("form.error.\(path)")
            }
        }
    }
}

/// A repeating group: a card with a count, numbered entries, and "Add an entry". The engine checks the entry
/// minimum (`form.validate`, engine v4) and the message shows on the group; only the maximum hides Add.
private struct RepeatGroupView: View {
    let question: FormQuestion
    let path: String
    @ObservedObject var controller: FormController
    let host: FormHost
    let scope: JSONObject
    @State private var removing: Int?

    private static func object(_ value: JSONValue) -> JSONObject {
        if case .object(let o) = value { return o }
        return [:]
    }

    var body: some View {
        let q = question
        var entries: [JSONValue] = []
        if case .array(let list)? = scope[q.id] { entries = list }
        let atMax: Bool = q.maxEntries.map { entries.count >= $0 } ?? false
        return VStack(alignment: .leading, spacing: Spacing.s12) {
            HStack {
                Text(verbatim: q.label).font(FieldFont.title).foregroundStyle(Contour.ink)
                Spacer()
                Text(verbatim: String(entries.count)).font(FieldFont.label).foregroundStyle(Contour.muted)
                    .accessibilityIdentifier("form.repeat.count.\(path)")
            }
            if let hint = q.hint { Text(verbatim: hint).font(FieldFont.caption).foregroundStyle(Contour.muted) }
            ForEach(Array(entries.enumerated()), id: \.offset) { i, entry in
                VStack(alignment: .leading, spacing: Spacing.s12) {
                    Divider()
                    HStack {
                        Text(verbatim: "#\(i + 1)").font(FieldFont.label).foregroundStyle(Contour.ink)
                        Spacer()
                        Button("form_remove_entry") { removing = i }
                            .accessibilityIdentifier("form.repeat.remove.\(path).\(i)")
                    }
                    ForEach(q.children, id: \.id) { child in
                        QuestionRow(question: child, controller: controller, host: host,
                                    prefix: ResponsePath.entryPrefix(groupPath: path, index: i), scope: Self.object(entry))
                    }
                }
            }
            if let error = controller.snapshot.errors[path] {
                Text(verbatim: error).font(FieldFont.caption).foregroundStyle(Contour.danger)
            }
            if !atMax {
                Button { controller.addEntry(path) } label: {
                    if let label = q.addLabel { Text(verbatim: label) } else { Text("form_add_entry") }
                }
                .buttonStyle(.bordered)
                .accessibilityIdentifier("form.repeat.add.\(path)")
            }
        }
        .padding(Spacing.s12)
        .background(Contour.surface1)
        .clipShape(RoundedRectangle(cornerRadius: Radius.lg))
        .confirmationDialog("form_entry_remove_title", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
                            titleVisibility: .visible) {
            Button("form_remove_entry", role: .destructive) {
                if let i = removing { controller.removeEntry(path, index: i) }
                removing = nil
            }
            Button("form_discard_keep", role: .cancel) { removing = nil }
        } message: {
            Text("form_entry_remove_message")
        }
    }
}
