// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// A layer a feature can be added to, as the template picker lists it.
struct CaptureTemplate: Equatable, Identifiable {
    var dataLayerId: String
    var layerKey: String
    /// The layer's name.
    var label: String
    var kind: GeometryKind
    /// One class of a layer drawn by unique values: its words, colour and the answer it starts the form with. Nil for a whole layer.
    var className: String?
    var color: String?
    var preset: ClassPreset?

    init(dataLayerId: String, layerKey: String, label: String, kind: GeometryKind, className: String? = nil, color: String? = nil, preset: ClassPreset? = nil) {
        self.dataLayerId = dataLayerId
        self.layerKey = layerKey
        self.label = label
        self.kind = kind
        self.className = className
        self.color = color
        self.preset = preset
    }

    /// The layer's id: what a draft and the form are matched by.
    var layerId: String { "\(dataLayerId)/\(layerKey)" }
    /// Unique among the rows of the Collect list, where several rows can share a layer.
    var id: String { className == nil ? layerId : "\(layerId)#\(preset?.value ?? className ?? "")" }
    /// The words on the row: the class, or the layer's name for a layer with one symbol.
    var rowLabel: String { className ?? label }

    /// True when the row matches what is typed in the Collect list's filter: a class word or the layer's name.
    func matches(_ filter: String) -> Bool {
        let f = filter.trimmingCharacters(in: .whitespacesAndNewlines)
        if f.isEmpty { return true }
        return label.localizedCaseInsensitiveContains(f) || (className?.localizedCaseInsensitiveContains(f) ?? false)
    }

    /// The rows one layer adds to the Collect list. A layer drawn by unique values has a row per class, in the
    /// author's order; every other layer has one row. Class breaks and time bins are ranges, not one value to start a
    /// form with, so they stay one row. A class whose value is empty is the layer's "no value" and starts nothing.
    static func rows(dataLayerId: String, layerKey: String, label: String, kind: GeometryKind, paint: LayerPaint?) -> [CaptureTemplate] {
        if case let .uniqueValues(field, categories)? = paint?.renderer, !field.isEmpty, !categories.isEmpty {
            return categories.map { c in
                CaptureTemplate(dataLayerId: dataLayerId, layerKey: layerKey, label: label, kind: kind,
                                className: c.value.isEmpty ? "(empty)" : c.value, color: c.color,
                                preset: c.value.isEmpty ? nil : ClassPreset(field: field, value: c.value))
            }
        }
        return [CaptureTemplate(dataLayerId: dataLayerId, layerKey: layerKey, label: label, kind: kind, color: paint?.swatchColor(kind))]
    }
}

/// A problem the engine's `geometry.validate` found.
struct GeometryProblem: Equatable {
    var code: String
    var need: Int?
    var have: Int?
}

/// Vertices to GeoJSON and back. No rule about whether a shape may be saved lives here; the engine owns that
/// (`geometry.validate`). Mirrors Android's `Geometries`.
enum Geometries {
    /// The GeoJSON for `vertices` as `kind`; a polygon's ring is closed for you. Nil with no vertices.
    static func geoJSON(_ kind: GeometryKind, _ vertices: [LatLon]) -> JSONValue? {
        guard let last = vertices.last else { return nil }
        func pos(_ p: LatLon) -> JSONValue { .array([.number(p.lon), .number(p.lat)]) }
        switch kind {
        case .point:
            return .object(["type": .string("Point"), "coordinates": pos(last)])
        case .line:
            return .object(["type": .string("LineString"), "coordinates": .array(vertices.map(pos))])
        case .polygon:
            let closed = vertices.count > 1 && vertices.first == vertices.last
            let ring = closed ? vertices : vertices + [vertices[0]]
            return .object(["type": .string("Polygon"), "coordinates": .array([.array(ring.map(pos))])])
        }
    }

    /// The vertices of a GeoJSON geometry, in order (a polygon's closing vertex dropped); empty for anything else.
    static func vertices(of geometry: JSONValue?) -> [LatLon] {
        guard case .object(let o)? = geometry, let coords = o["coordinates"] else { return [] }
        switch o["type"]?.stringValue {
        case "Point": return position(coords).map { [$0] } ?? []
        case "LineString": return skippingBad(coords)
        case "Polygon":
            guard case .array(let rings) = coords, let first = rings.first else { return [] }
            let ring = skippingBad(first)
            return ring.count > 1 && ring.first == ring.last ? Array(ring.dropLast()) : ring
        default: return []
        }
    }

    /// The engine's name for `kind`, for `geometry.validate`'s `expected`.
    static func engineName(_ kind: GeometryKind) -> String {
        switch kind {
        case .point: return "Point"
        case .line: return "LineString"
        case .polygon: return "Polygon"
        }
    }

    /// The readable positions of a coordinate list; one bad position is skipped, not a reason to show nothing.
    private static func skippingBad(_ value: JSONValue) -> [LatLon] {
        guard case .array(let items) = value else { return [] }
        return items.compactMap(position)
    }

    static func position(_ value: JSONValue) -> LatLon? {
        guard case .array(let a) = value, a.count >= 2, case .number(let lon) = a[0], case .number(let lat) = a[1] else { return nil }
        return LatLon(lat: lat, lon: lon)
    }

    static func positions(_ value: JSONValue) -> [LatLon]? {
        guard case .array(let items) = value else { return nil }
        var out: [LatLon] = []
        for item in items {
            guard let p = position(item) else { return nil }
            out.append(p)
        }
        return out
    }
}

/// The decisions capture asks the shared engine about a placed shape.
protocol GeometryChecking {
    /// Problems with `geometry` for a layer of `kind`; empty means fit to save.
    func validate(_ geometry: JSONValue, kind: GeometryKind) async throws -> [GeometryProblem]
}

struct FieldEngineGeometry: GeometryChecking {
    let engine: FieldEngine

    func validate(_ geometry: JSONValue, kind: GeometryKind) async throws -> [GeometryProblem] {
        let args: JSONValue = .object(["geometry": geometry, "expected": .string(Geometries.engineName(kind))])
        guard case .object(let result) = try await engine.callJSON("geometry.validate", args) else {
            throw FormEngineError(message: "geometry.validate returned a non-object")
        }
        if case .bool(true)? = result["ok"] { return [] }
        guard case .array(let problems)? = result["problems"] else { return [] }
        // A refusal must never read as "fit to save": a problem with no code still counts, as Android's does.
        return problems.compactMap { p in
            guard case .object(let o) = p else { return nil }
            let code = o["code"]?.stringValue ?? "unknown"
            func int(_ key: String) -> Int? { if case .number(let n)? = o[key] { return Int(n) } else { return nil } }
            return GeometryProblem(code: code, need: int("need"), have: int("have"))
        }
    }
}
