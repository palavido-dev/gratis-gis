// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// An area buffer answered on a form: one point and a distance in metres. The same answer as the web form
/// (`{ input: Point, distanceMeters }`, packages/form-schema map-answers.ts); the portal draws the stored polygon when the
/// record is saved, so the circle this phone shows is only a preview ("about"). Mirrors Android's `BufferAnswer`.
enum BufferAnswer {
    /// The widest buffer the portal draws, in metres (a question's own limit can only lower it).
    static let maxDistanceM = 100_000.0
    private static let earthRadiusM = 6_371_008.8
    private static let feet = 0.3048

    /// A point and how far the area reaches around it.
    struct Buffer: Equatable {
        var point: LatLon
        var meters: Double
    }

    /// The widest distance a question allows.
    static func maxFor(_ questionMax: Double?) -> Double {
        min(maxDistanceM, (questionMax ?? 0) > 0 ? questionMax! : maxDistanceM)
    }

    /// The distance a new buffer starts at: the question's default, else 100 m, within 1 and `limit`.
    static func startFor(_ defaultMeters: Double?, limit: Double) -> Double {
        min(max((defaultMeters ?? 0) > 0 ? defaultMeters! : 100, 1), limit)
    }

    /// The point and distance a stored answer holds, or nil when it holds no usable pair.
    static func read(_ answer: JSONValue?) -> Buffer? {
        guard case .object(let obj)? = answer, case .object(let input)? = obj["input"],
              case .string("Point")? = input["type"], case .array(let c)? = input["coordinates"], c.count >= 2,
              case .number(let lon) = c[0], case .number(let lat) = c[1],
              case .number(let meters)? = obj["distanceMeters"] else { return nil }
        guard lon.isFinite, lat.isFinite, meters.isFinite, meters > 0 else { return nil }
        return Buffer(point: LatLon(lat: lat, lon: lon), meters: meters)
    }

    /// The answer for `buffer`: coordinates to seven decimals, the distance to a tenth of a metre. Nothing the portal owns.
    static func answer(_ buffer: Buffer) -> JSONValue {
        .object([
            "input": .object(["type": .string("Point"), "coordinates": .array([.number(round7(ShapeAnswer.wrapLon(buffer.point.lon))), .number(round7(buffer.point.lat))])]),
            "distanceMeters": .number((buffer.meters * 10).rounded() / 10),
        ])
    }

    /// Whether a circle of `meters` around `point` cannot be drawn as one ring (it reaches a pole or crosses the 180 degree
    /// line): the same test as the portal's (form-schema `bufferDrawProblem`).
    static func cannotDraw(_ point: LatLon, _ meters: Double) -> Bool {
        guard point.lon.isFinite, point.lat.isFinite, meters.isFinite, meters > 0 else { return false }
        let d = meters / earthRadiusM
        if abs(point.lat) + d * 180 / .pi >= 90 { return true }
        let rad = Double.pi / 180
        let lat1 = point.lat * rad
        for i in 0..<64 {
            let bearing = 2 * Double.pi * Double(i) / 64
            let lat2 = asin(sin(lat1) * cos(d) + cos(lat1) * sin(d) * cos(bearing))
            let lon2 = point.lon * rad + atan2(sin(bearing) * sin(d) * cos(lat1), cos(d) - sin(lat1) * sin(lat2))
            let deg = lon2 / rad
            if deg < -180 || deg > 180 { return true }
        }
        return false
    }

    /// The outline of the preview circle, open (the map closes it).
    static func previewRing(_ buffer: Buffer, steps: Int = 64) -> [LatLon] {
        let rad = Double.pi / 180
        let d = buffer.meters / earthRadiusM
        let lat1 = buffer.point.lat * rad
        let lon1 = buffer.point.lon * rad
        return (0..<steps).map { i in
            let b = 2 * Double.pi * Double(i) / Double(steps)
            let lat2 = asin(sin(lat1) * cos(d) + cos(lat1) * sin(d) * cos(b))
            let lon2 = lon1 + atan2(sin(b) * sin(d) * cos(lat1), cos(d) - sin(lat1) * sin(lat2))
            return LatLon(lat: lat2 / rad, lon: lon2 / rad)
        }
    }

    /// What the map draws while the buffer is placed: the circle, lightly filled, and one dot on its centre.
    static func sketchJSON(_ buffer: Buffer?) -> String {
        guard let buffer else { return CaptureSketch.empty }
        func pos(_ p: LatLon) -> JSONValue { .array([.number(p.lon), .number(p.lat)]) }
        let ring = previewRing(buffer)
        let circle = JSONValue.object(["type": .string("Feature"), "properties": .object(["last": .bool(false)]),
                                       "geometry": .object(["type": .string("Polygon"), "coordinates": .array([.array((ring + [ring[0]]).map(pos))])])])
        let centre = JSONValue.object(["type": .string("Feature"), "properties": .object(["last": .bool(true)]),
                                       "geometry": .object(["type": .string("Point"), "coordinates": pos(buffer.point)])])
        return JSONValue.object(["type": .string("FeatureCollection"), "features": .array([circle, centre])]).jsonString
    }

    /// A slider position from 0 to 1 on a log scale, so 5 m is as easy to set as 5 km.
    static func sliderOf(_ meters: Double, limit: Double) -> Double {
        limit <= 1 ? 1 : min(1, max(0, log(max(1, meters)) / log(limit)))
    }

    /// The distance a slider position stands for, in tidy steps (whole metres or feet under 100, then 5, 50 and 500).
    static func metersAt(_ position: Double, limit: Double, imperial: Bool = false) -> Double {
        let unit = imperial ? feet : 1.0
        let v = exp(position * log(max(1, limit))) / unit
        let step = v < 100 ? 1.0 : v < 1000 ? 5.0 : v < 10_000 ? 50.0 : 500.0
        return min(max(((v / step).rounded() * step * unit * 10).rounded() / 10, 1), limit)
    }

    /// The one distance a question that locks its distance allows (to 0.1 m), or nil when it is free: the default (100 m
    /// with none) kept within 1 m and the widest distance. The portal holds a changed answer to exactly this.
    static func lockedMeters(lock: Bool, defaultMeters: Double?, questionMax: Double?) -> Double? {
        guard lock else { return nil }
        let d = (defaultMeters ?? 0) > 0 ? defaultMeters! : 100
        return (min(max(d, 1), maxFor(questionMax)) * 10).rounded() / 10
    }

    /// Why a distance changed when a point was placed: the question fixes it, or lowered its maximum below it.
    enum Note { case locked, atMost }

    struct Placement: Equatable {
        var meters: Double
        var note: Note?
    }

    /// Placing the point keeps the distance, unless the question fixes it or lowered its maximum since.
    static func placement(current: Double, locked: Double?, limit: Double) -> Placement {
        if let locked { return Placement(meters: locked, note: (current * 10).rounded() / 10 != locked ? .locked : nil) }
        if current > limit { return Placement(meters: limit, note: .atMost) }
        return Placement(meters: current, note: nil)
    }

    /// A typed distance in metres (feet when `imperial`), within 1 m and `limit`; `clamped` says if it was pulled in.
    struct Typed: Equatable {
        var meters: Double
        var clamped: Bool
    }

    /// What a typed distance means, or nil when it is no distance (empty, text, zero or less).
    static func parseDistance(_ text: String, imperial: Bool, limit: Double) -> Typed? {
        let cleaned = text.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: ",", with: ".")
        guard let n = Double(cleaned), n.isFinite, n > 0 else { return nil }
        let m = (n * (imperial ? feet : 1) * 10).rounded() / 10
        if m > limit { return Typed(meters: limit, clamped: true) }
        if m < 1 { return Typed(meters: 1, clamped: true) }
        return Typed(meters: m, clamped: false)
    }

    /// The distance in the unit shown as plain text for the box: whole feet, or metres to a tenth.
    static func shown(_ meters: Double, imperial: Bool) -> String {
        if imperial { return String(Int((meters / feet).rounded())) }
        let v = (meters * 10).rounded() / 10
        return v == v.rounded() ? String(Int(v)) : String(v)
    }

    /// "About 150 m" in the person's units.
    static func about(_ meters: Double, locale: Locale = .current) -> String { Measure.formatLength(meters, locale: locale) }

    /// "About 150 m around a point" for an answer of an area buffer question; nil when it holds no usable pair.
    static func describe(_ answer: JSONValue?, locale: Locale = .current) -> String? {
        guard let buffer = read(answer) else { return nil }
        return String(format: String(localized: "buffer_words"), about(buffer.meters, locale: locale))
    }

    private static func round7(_ v: Double) -> Double { (v * 1e7).rounded() / 1e7 }
}
