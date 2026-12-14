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

    /// The schema with a location question the person must answer. A form that names a top-level geopoint question as
    /// its location keeps it (made required: the record cannot be saved without a place). Any other form, such as one
    /// built from the layer's fields, or one that names a question in a group or of another kind (which cannot be
    /// read back as a point), gets one added at the top.
    static func withLocationQuestion(_ schema: JSONObject, label: String) -> JSONObject {
        var out = schema
        let questions: [JSONValue]
        if case .array(let qs)? = schema["questions"] { questions = qs } else { questions = [] }
        if let id = questionId(schema), questions.contains(where: { $0["id"]?.stringValue == id && $0["type"]?.stringValue == "geopoint" }) {
            out["questions"] = .array(questions.map { q in
                guard case .object(var o) = q, o["id"]?.stringValue == id else { return q }
                o["required"] = .bool(true)
                return .object(o)
            })
            return out
        }
        // A named geopoint inside a group is dropped, or its {lat,lng} answer would be saved as an ordinary attribute.
        let kept = questionId(schema).map { dropGeopoint(questions, id: $0) } ?? questions
        let added: JSONValue = .object(["id": .string(questionId), "type": .string("geopoint"), "label": .string(label), "required": .bool(true)])
        out["questions"] = .array([added] + kept)
        out["geometryQuestionId"] = .string(questionId)
        return out
    }

    /// `questions` without any geopoint question with the id `id`, at any depth of groups.
    private static func dropGeopoint(_ questions: [JSONValue], id: String) -> [JSONValue] {
        questions.compactMap { q -> JSONValue? in
            guard case .object(var o) = q else { return q }
            if o["type"]?.stringValue == "geopoint", o["id"]?.stringValue == id { return nil }
            if case .array(let kids)? = o["children"] { o["children"] = .array(dropGeopoint(kids, id: id)) }
            return .object(o)
        }
    }

    /// The GeoJSON point for a location answer `{ lat, lng }`, or nil when there is no usable one.
    static func point(from answer: JSONValue?) -> JSONValue? {
        guard case .number(let lat)? = answer?["lat"], case .number(let lng)? = answer?["lng"],
              lat.isFinite, lng.isFinite, abs(lat) <= 90, abs(lng) <= 180 else { return nil }
        return .object(["type": .string("Point"), "coordinates": .array([.number(lng), .number(lat)])])
    }

    /// True when the location `answer` is exactly the point (`lat`, `lng`): it was filled from that receiver fix, not typed.
    static func matches(_ answer: JSONValue?, lat: Double, lng: Double) -> Bool {
        guard case .number(let a)? = answer?["lat"], case .number(let b)? = answer?["lng"] else { return false }
        return a == lat && b == lng
    }
}
