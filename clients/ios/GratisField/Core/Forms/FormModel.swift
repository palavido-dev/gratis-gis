// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

typealias JSONObject = [String: JSONValue]

/// How the renderer draws a question. Only what to draw; whether it is visible, required or valid is the
/// engine's call. Mirrors Android's `QuestionKind`.
enum QuestionKind: Hashable {
    case text, multiline, email, url, phone, number, integer, boolean
    case selectOne, selectMany, date, time, dateTime
    case note, divider, calculated
    case photo, group
    /// A group the person adds entries to: each entry is an object of the children.
    case repeatGroup
    case signature, geopoint, barcode, audio, video, file
    /// A path drawn on a map (the answer is a GeoJSON LineString) and an area (a Polygon with one ring).
    case geotrace, geoshape
    /// An area around one point: the answer is the point and a distance (the portal draws the polygon).
    case areaBuffer
    /// A feature of another layer: the answer is a reference to it (item, layer, feature id).
    case pickFeature
    /// Stops in order and a way of travelling: the answer is the stops and the mode (the portal draws the road).
    case route
    /// A range slider, a row of stars, hearts or thumbs, a likert row and an NPS scale: each answers with a number.
    case slider, rating, likert, nps
    /// Choices put in order, best first: the answer is the picked choices' values in that order.
    case ranking
    /// A grid with one choice per row (the answer is row id to the chosen column's value) and one with a rating per row
    /// (row id to a whole number).
    case matrixSingle, matrixRating
    /// A grid with several choices per row (row id to a list of column values) and one with a dropdown for each column of
    /// each row (row id to column value to the chosen value).
    case matrixMulti, matrixDropdown
    /// A consent box with long text, a name in parts and an address in parts.
    case acknowledge, name, address
    /// Choices drawn as pictures with their labels: the answer is the chosen value, or a list of values when `multi`.
    case imageChoice
    /// A picture with an optional caption. No answer.
    case imageDisplay
    /// Points placed on a picture: the answer is a list of {x, y} fractions of the picture's width and height.
    case imageHotspot
    /// A drawing, optionally over a picture: the answer is one picture as a data URL (see `SketchBudget`).
    case sketch
    /// A page break (form mode). Not drawn; it splits `FormModel.pages`.
    case page
    /// A question type this release cannot capture: shown as a read-only "Fill this question on the web" row.
    case unsupported
    /// Never drawn: hidden values.
    case skipped
}

/// A row of a grid question; the id is the key in the answer, so the label can change.
struct MatrixRow: Equatable {
    var id: String
    var label: String
}

/// A column of a single-choice grid; the value is what the answer holds.
struct MatrixColumn: Equatable {
    var value: String
    var label: String
    /// A dropdown grid's own choices for this column.
    var choices: [FormChoice] = []
}

struct FormChoice: Equatable {
    var value: String
    var label: String
    /// An image choice's picture address as the author wrote it, and its alternate text.
    var imageUrl: String?
    var alt: String?
}

struct FormQuestion: Equatable {
    var id: String
    var type: String
    var kind: QuestionKind
    var label: String
    var hint: String?
    var placeholder: String?
    var choices: [FormChoice] = []
    /// Select-one drawn as a dropdown rather than radio buttons.
    var dropdown = false
    var children: [FormQuestion] = []
    /// A repeating group.
    var isRepeat = false
    /// Declared attachment cap on a photo, audio or file question, if any.
    var maxCount: Int?
    /// Declared entry limits on a repeating group.
    var minEntries: Int?
    var maxEntries: Int?
    /// The label of the repeating group's add button, when the author wrote one.
    var addLabel: String?
    /// The `accept` filter of a file question, as the author wrote it.
    var accept: String?
    /// Declared clip length cap on an audio or video question, in seconds.
    var maxDurationSec: Int?
    /// Declared bounds of a number or integer question.
    var min: Double?
    var max: Double?
    /// Declared byte cap on an attachment question.
    var maxBytes: Int64?
    /// The author's chosen pick list, resolved at runtime. Nil when the choices are inline.
    var pickListId: String?
    /// A ranking's cap on how many choices can be ranked; nil means all of them.
    var maxRanked: Int?
    /// A grid's rows and (single-choice grids) columns, and whether every row must be answered.
    var rows: [MatrixRow] = []
    var columns: [MatrixColumn] = []
    var perRowRequired = false
    /// A several-choices grid's bounds on how many columns a row may have chosen.
    var perRowMin: Int?
    var perRowMax: Int?
    /// An image choice's multiple selection, and its bounds on how many may be picked.
    var multi = false
    var minSelected: Int?
    var maxSelected: Int?
    /// An image display's picture address as the author wrote it, and its alternate text (its caption is `caption`).
    var imageUrl: String?
    var alt: String?
    /// An image hotspot's cap on how many points may be placed; nil reads as 1.
    var maxPoints: Int?
    /// A sketch's width over height (nil reads as 16 to 9) and the picture behind it, as the author wrote them.
    var aspectRatio: Double?
    var backgroundImageUrl: String?
    /// The barcode formats a barcode question accepts; empty accepts any.
    var formats: [String] = []
    /// An area buffer's starting distance, its widest distance and whether the person may change it, in metres.
    var defaultDistanceMeters: Double?
    var maxDistanceMeters: Double?
    var lockDistance = false
    /// A route's fewest and most stops, its starting way of travelling and the ways it offers (empty offers all).
    var minWaypoints: Int?
    var maxWaypoints: Int?
    var routeProfile: String?
    var routeProfiles: [String] = []
    /// A pick-a-feature question's source: the data layer item, and its sublayer (nil reads as the first).
    var sourceItemId: String?
    var sourceLayerKey: String?
    /// How a location question is taken, as the author set it: auto, gps, map or manual (nil reads as auto).
    var capture: String?
    /// True when the question has a `calculate` expression: the engine fills it, a person does not.
    var calculated = false
    /// A slider's step; nil reads as 1.
    var step: Double?
    /// A likert question's number of points; nil reads as 5.
    var points: Int?
    /// A rating's icon: star, heart or thumb (nil reads as star).
    var shape: String?
    /// The words at the left end, the middle and the right end of a likert scale.
    var leftLabel: String?
    var centerLabel: String?
    var rightLabel: String?
    /// The line an NPS question shows above its scale.
    var caption: String?
    /// The text an acknowledge question shows above its box, and the words beside the box (nil reads as the default).
    var body: String?
    var agreeLabel: String?
    /// The parts a name or address question asks for, in the schema's names; empty reads as the web's default set.
    var components: [String] = []
}

/// One screen of a form in form mode: a title and the questions up to the next page break.
struct FormPage: Equatable {
    var title: String
    var questions: [FormQuestion]
}

struct FormModel: Equatable {
    var title: String
    /// Every question in order, page breaks included (kind `.page`).
    var questions: [FormQuestion]

    /// The form split at its page breaks. One page means no breaks: the form is drawn as a single scroll, as
    /// in map mode. Content before the first break forms a first page with the form's own title.
    var pages: [FormPage] {
        var out: [FormPage] = []
        var title = self.title
        var current: [FormQuestion] = []
        for q in questions {
            if q.kind == .page {
                if !current.isEmpty || !out.isEmpty { out.append(FormPage(title: title, questions: current)) }
                title = q.label
                current = []
            } else {
                current.append(q)
            }
        }
        if !current.isEmpty || out.isEmpty { out.append(FormPage(title: title, questions: current)) }
        return out
    }

    /// True when the form has page breaks and is drawn one page at a time.
    var paged: Bool { pages.count > 1 }

    /// The question with `id`, wherever it sits in the groups.
    func find(_ id: String) -> FormQuestion? { Self.search(questions, id) }

    private static func search(_ list: [FormQuestion], _ id: String) -> FormQuestion? {
        for q in list {
            if q.id == id { return q }
            if let hit = search(q.children, id) { return hit }
        }
        return nil
    }
}

/// Reads the questions out of a cached `FormSchema` (see `packages/form-schema`). Pure data extraction: it
/// keeps what a renderer needs to draw a control and nothing the engine decides.
enum FormModelParser {
    static func parse(_ schema: JSONObject, withoutQuestionId: String? = nil, keepGeometryQuestion: Bool = false) -> FormModel {
        let skip = keepGeometryQuestion ? nil : (withoutQuestionId ?? str(schema["geometryQuestionId"]))
        return FormModel(title: str(schema["title"]) ?? "", questions: parseList(schema["questions"], skipId: skip, insideRepeat: false))
    }

    private static func parseList(_ value: JSONValue?, skipId: String?, insideRepeat: Bool) -> [FormQuestion] {
        guard case .array(let items)? = value else { return [] }
        var out: [FormQuestion] = []
        for item in items {
            if case .object(let q) = item, let parsed = parseQuestion(q, skipId: skipId, insideRepeat: insideRepeat) { out.append(parsed) }
        }
        return out
    }

    private static func parseQuestion(_ q: JSONObject, skipId: String?, insideRepeat: Bool) -> FormQuestion? {
        guard let id = str(q["id"]) else { return nil }
        // The map supplies the geometry in the field app; the form's own location question would be a
        // second, required way to say it.
        if id == skipId { return nil }
        guard let type = str(q["type"]) else { return nil }
        var choices: [FormChoice] = []
        if case .array(let raw)? = q["choices"] {
            for c in raw {
                if case .object(let o) = c, let v = str(o["value"]) { choices.append(FormChoice(value: v, label: str(o["label"]) ?? v, imageUrl: str(o["imageUrl"]), alt: str(o["alt"]))) }
            }
        }
        let isRepeat = isTruthy(q["repeat"])
        // A pick list's entries are put into `choices` before the form is parsed (see PickListResolver).
        // Choices still empty here means the list is not on this device, and the question stays a web row.
        let calculated: Bool = { if let c = q["calculate"], c != .null { return true } else { return false } }()
        // A grid's rows and columns are inline in the form. The web reads no pick list for its rows (rowsPickListId is in
        // the schema but the web runtime never uses it), so the phone does not either.
        var rows: [MatrixRow] = []
        if case .array(let raw)? = q["rows"] {
            for r in raw { if case .object(let o) = r, let rid = str(o["id"]) { rows.append(MatrixRow(id: rid, label: str(o["label"]) ?? rid)) } }
        }
        var columns: [MatrixColumn] = []
        if case .array(let raw)? = q["columns"] {
            for c in raw {
                guard case .object(let o) = c, let v = str(o["value"]) else { continue }
                var colChoices: [FormChoice] = []
                if case .array(let rawChoices)? = o["choices"] {
                    for ch in rawChoices { if case .object(let co) = ch, let cv = str(co["value"]) { colChoices.append(FormChoice(value: cv, label: str(co["label"]) ?? cv)) } }
                }
                columns.append(MatrixColumn(value: v, label: str(o["label"]) ?? v, choices: colChoices))
            }
        }
        let hasGrid = !rows.isEmpty && (type == "matrix-rating" || !columns.isEmpty)
        let kind = kindOf(type: type, isRepeat: isRepeat, hasInlineChoices: !choices.isEmpty, hasCalculate: calculated, insideRepeat: insideRepeat, hasGrid: hasGrid)
        var repeatObj: JSONObject?
        if case .object(let o)? = q["repeat"] { repeatObj = o }
        var question = FormQuestion(id: id, type: type, kind: kind, label: str(q["label"]) ?? id)
        question.hint = str(q["hint"])
        question.placeholder = str(q["placeholder"])
        question.choices = choices
        question.dropdown = str(q["appearance"]) == "dropdown"
        if type == "group" { question.children = parseList(q["children"], skipId: skipId, insideRepeat: insideRepeat || isRepeat) }
        question.isRepeat = type == "group" && isRepeat
        question.maxCount = int(q["maxCount"])
        question.minEntries = int(repeatObj?["min"])
        question.maxEntries = int(repeatObj?["max"])
        question.addLabel = str(repeatObj?["addLabel"])
        question.accept = str(q["accept"])
        question.capture = str(q["capture"])
        question.defaultDistanceMeters = num(q["defaultDistanceMeters"])
        question.maxDistanceMeters = num(q["maxDistanceMeters"])
        if case .bool(true)? = q["lockDistance"] { question.lockDistance = true }
        question.minWaypoints = int(q["minWaypoints"])
        question.maxWaypoints = int(q["maxWaypoints"])
        question.routeProfile = str(q["profile"])
        if case .array(let list)? = q["profiles"] { question.routeProfiles = list.compactMap { if case .string(let v) = $0 { return v } else { return nil } } }
        question.sourceItemId = str(q["sourceItemId"]).flatMap { $0.isEmpty ? nil : $0 }
        question.sourceLayerKey = str(q["sourceLayerKey"]).flatMap { $0.isEmpty ? nil : $0 }
        question.calculated = calculated
        question.maxDurationSec = int(q["maxDurationSec"])
        question.maxBytes = int(q["maxBytes"]).map { Int64($0) }
        question.min = num(q["min"])
        question.max = num(q["max"])
        question.step = num(q["step"])
        question.points = int(q["points"])
        question.shape = str(q["shape"])
        question.leftLabel = str(q["leftLabel"])
        question.centerLabel = str(q["centerLabel"])
        question.rightLabel = str(q["rightLabel"])
        question.caption = str(q["caption"])
        question.body = str(q["body"])
        question.agreeLabel = str(q["agreeLabel"])
        if case .array(let parts)? = q["components"] { question.components = parts.compactMap { str($0) } }
        question.pickListId = str(q["pickListId"])
        question.maxRanked = int(q["maxRanked"])
        question.rows = rows
        question.columns = columns
        if case .bool(true)? = q["perRowRequired"] { question.perRowRequired = true }
        question.perRowMin = int(q["perRowMinSelected"])
        question.perRowMax = int(q["perRowMaxSelected"])
        if case .bool(true)? = q["multi"] { question.multi = true }
        question.minSelected = int(q["minSelected"])
        question.maxSelected = int(q["maxSelected"])
        question.imageUrl = str(q["imageUrl"])
        question.alt = str(q["alt"])
        question.maxPoints = int(q["maxPoints"])
        question.aspectRatio = num(q["aspectRatio"])
        question.backgroundImageUrl = str(q["backgroundImageUrl"])
        if case .array(let formats)? = q["formats"] { question.formats = formats.compactMap { str($0) } }
        return question
    }

    static func kindOf(type: String, isRepeat: Bool, hasInlineChoices: Bool, hasCalculate: Bool, insideRepeat: Bool = false, hasGrid: Bool = false) -> QuestionKind {
        switch type {
        case "text", "regex": return .text
        case "multiline": return .multiline
        case "email": return .email
        case "url": return .url
        case "phone": return .phone
        case "number": return .number
        case "integer": return .integer
        case "boolean": return .boolean
        case "select-one": return hasInlineChoices ? .selectOne : .unsupported
        case "select-many": return hasInlineChoices ? .selectMany : .unsupported
        case "date": return .date
        case "time": return .time
        case "datetime": return .dateTime
        case "note": return .note
        case "divider": return .divider
        case "calculated": return .calculated
        // Files are kept on the device and uploaded with the record. A file in an entry of a repeating group is named in
        // the entry's answer by a placeholder and put in place when the record is sent.
        case "photo": return .photo
        case "signature": return .signature
        case "audio": return .audio
        case "video": return .video
        case "file": return .file
        case "geopoint": return .geopoint
        case "geotrace": return .geotrace
        case "geoshape": return .geoshape
        case "area-buffer": return .areaBuffer
        case "pick-feature": return .pickFeature
        case "route": return .route
        case "barcode": return .barcode
        case "acknowledge": return .acknowledge
        case "name": return .name
        case "address": return .address
        case "ranking": return hasInlineChoices ? .ranking : .unsupported
        case "matrix-single": return hasGrid ? .matrixSingle : .unsupported
        case "matrix-multi": return hasGrid ? .matrixMulti : .unsupported
        case "matrix-dropdown": return hasGrid ? .matrixDropdown : .unsupported
        case "matrix-rating": return hasGrid ? .matrixRating : .unsupported
        case "slider": return .slider
        case "rating": return .rating
        case "likert": return .likert
        case "nps": return .nps
        case "group": return isRepeat ? .repeatGroup : .group
        case "page": return insideRepeat ? .skipped : .page
        // An image choice has no pick list, so it is drawn as the web draws it, empty or not.
        case "image-choice": return .imageChoice
        case "image-display": return .imageDisplay
        case "image-hotspot": return .imageHotspot
        case "sketch": return .sketch
        case "hidden": return .skipped
        // A calculated value on an otherwise unsupported type is still just a value to show.
        default: return hasCalculate ? .calculated : .unsupported
        }
    }

    /// The schema with one question (and its descendants) removed, for the engine.
    static func withoutQuestion(_ schema: JSONObject, id: String?) -> JSONObject {
        guard let id, case .array(let qs)? = schema["questions"] else { return schema }
        var out = schema
        out["questions"] = .array(strip(qs, id: id))
        return out
    }

    private static func strip(_ items: [JSONValue], id: String) -> [JSONValue] {
        var out: [JSONValue] = []
        for el in items {
            guard case .object(var o) = el else { out.append(el); continue }
            if str(o["id"]) == id { continue }
            if case .array(let kids)? = o["children"] { o["children"] = .array(strip(kids, id: id)) }
            out.append(.object(o))
        }
        return out
    }

    private static func str(_ v: JSONValue?) -> String? { v?.stringValue }

    private static func num(_ v: JSONValue?) -> Double? { if case .number(let n)? = v { return n } else { return nil } }

    private static func int(_ v: JSONValue?) -> Int? {
        guard let n = num(v), n.isFinite, n == n.rounded(), abs(n) < 9e15 else { return nil }
        return Int(n)
    }

    /// Present, not null and not the text "false".
    private static func isTruthy(_ v: JSONValue?) -> Bool {
        guard let v, v != .null else { return false }
        if case .string(let s) = v, s == "false" { return false }
        if case .bool(let b) = v { return b }
        return true
    }
}
