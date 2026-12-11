// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// A record on a point layer that is added from a form with no map to place it on (a form-first collection whose
/// target is a spatial layer). The form's own location question places it, as in Survey123: the answer becomes the
/// record's geometry and is not kept as an attribute. Mirrors Android's `FormPlacement`.
enum FormPlacement {
    /// The id given to the location question when the form has none of its own.
    static let questionId = "_location"

    /// True for a layer whose records are single points, the only shape a location question can place.
    static func isPointLayer(_ geometryType: String?) -> Bool {
        switch geometryType?.lowercased() {
        case "point", "multipoint": return true
        default: return false
        }
    }

    /// The id of the form's location question, or nil when it names none.
    static func questionId(_ schema: JSONObject) -> String? {
        guard let id = schema["geometryQuestionId"]?.stringValue, !id.isEmpty else { return nil }
        return id
    }

    /// The schema with a location question the person must answer. A form that already names one keeps it (made
    /// required: the record cannot be saved without a place). A form that names none, such as one built from the
    /// layer's fields, gets one added at the top.
    static func withLocationQuestion(_ schema: JSONObject, label: String) -> JSONObject {
        var out = schema
        let questions: [JSONValue]
        if case .array(let qs)? = schema["questions"] { questions = qs } else { questions = [] }
        if let id = questionId(schema) {
            out["questions"] = .array(questions.map { requireIn($0, id: id) })
            return out
        }
        let added: JSONValue = .object(["id": .string(questionId), "type": .string("geopoint"), "label": .string(label), "required": .bool(true)])
        out["questions"] = .array([added] + questions)
        out["geometryQuestionId"] = .string(questionId)
        return out
    }

    private static func requireIn(_ q: JSONValue, id: String) -> JSONValue {
        guard case .object(var o) = q else { return q }
        if o["id"]?.stringValue == id { o["required"] = .bool(true); return .object(o) }
        if case .array(let kids)? = o["children"] { o["children"] = .array(kids.map { requireIn($0, id: id) }) }
        return .object(o)
    }

    /// The GeoJSON point for a location answer `{ lat, lng }`, or nil when there is no usable one.
    static func point(from answer: JSONValue?) -> JSONValue? {
        guard case .number(let lat)? = answer?["lat"], case .number(let lng)? = answer?["lng"],
              lat.isFinite, lng.isFinite, abs(lat) <= 90, abs(lng) <= 180 else { return nil }
        return .object(["type": .string("Point"), "coordinates": .array([.number(lng), .number(lat)])])
    }
}
