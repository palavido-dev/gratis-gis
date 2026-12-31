// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Reads a stored record back through its layer's form: the same form the record was filled in with, so choices read
/// as their labels and rule-hidden questions stay out (Android `FeatureDetailsViewModel` with `FormReadout`).
enum FeatureReadout {
    /// The labelled values to show. When the form cannot be read (not on the device, too new for this build, engine
    /// error) the layer's own labels and values are shown instead, so a record always shows something.
    static func fields(layer: LayerRecord, properties: JSONValue?, db: FieldDatabase, engine: FieldEngine, scope: AccountScope?,
                       names: [String: String] = [:]) async -> [DetailField] {
        let props = properties?.objectValue ?? [:]
        let fallback = FeatureDetails.plainFields(fieldsJson: layer.fieldsJson, properties: props)
        do {
            let (rawSchema, requiredVersion) = try await FormCaptureModel.schema(for: layer, db: db, engine: engine)
            let schema = try await FormCaptureModel.resolvePickLists(rawSchema, db: db, scope: scope)
            let session = FormSession(schema: schema, engine: FieldEngineFormEngine(engine: engine))
            if await session.engineGate(requiredVersion: requiredVersion) != nil { return fallback }
            let snapshot = try await session.open(props)
            let rows = FormReadout.rows(questions: session.model.questions, response: snapshot.response, states: snapshot.states, words: words, names: names)
            return rows.map { DetailField(label: $0.label, value: $0.value, files: $0.files) }
        } catch {
            return fallback
        }
    }

    static var words: ReadoutWords {
        ReadoutWords(yes: String(localized: "form_yes"), no: String(localized: "form_no"), notSet: String(localized: "details_not_set"), unnamedFile: String(localized: "form_stored_unnamed"),
                     points: { n, max in String(format: String(localized: max == 1 ? "form_hotspot_count_one" : "form_hotspot_count_other"), n, max) },
                     drawing: String(localized: "form_sketch_desc"),
                     shape: { type, answer in
                         if type == "pick-feature" { return PickAnswer.describe(answer) }
                         if type == "route" { return RouteAnswer.describe(answer) }
                         return type == "area-buffer" ? BufferAnswer.describe(answer) : ShapeAnswer.describe(type: type, answer: answer)
                     },
                     shapeUnreadable: String(localized: "form_shape_unreadable"),
                     photos: { n in String.localizedStringWithFormat(NSLocalizedString("details_photos", comment: ""), n) })
    }
}
