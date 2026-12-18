// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// How long a line is and how big a polygon, for the shape bar ("5 vertices, 124 m"). Field-sized shapes only:
/// lengths are great-circle, and areas are measured on a flat projection around the shape's own centre, which is
/// within a fraction of a percent for anything a person walks. A ring that crosses itself gives its net signed
/// area, and longitudes are not wrapped across the antimeridian. Units follow the locale like the portal's
/// (imperial for US, Liberia and Myanmar). Mirrors Android's `Measure`.
enum Measure {
    private static let earthRadiusM = 6_371_008.8
    private static let imperialRegions: Set<String> = ["US", "LR", "MM"]

    /// The length of the path through `vertices`, in metres.
    static func lengthMetres(_ vertices: [LatLon]) -> Double {
        zip(vertices, vertices.dropFirst()).reduce(0) { $0 + haversine($1.0, $1.1) }
    }

    /// The area inside `vertices` taken as a ring (it need not repeat the first vertex), in square metres.
    static func areaSquareMetres(_ vertices: [LatLon]) -> Double {
        if vertices.count < 3 { return 0 }
        let lat0 = vertices.map(\.lat).reduce(0, +) / Double(vertices.count) * .pi / 180
        let lon0 = vertices.map(\.lon).reduce(0, +) / Double(vertices.count)
        var xy: [(x: Double, y: Double)] = []
        for v in vertices {
            let x = (v.lon - lon0) * .pi / 180 * cos(lat0) * earthRadiusM
            let y = v.lat * .pi / 180 * earthRadiusM
            xy.append((x, y))
        }
        var twice = 0.0
        for i in xy.indices {
            let a = xy[i]
            let b = xy[(i + 1) % xy.count]
            twice += a.x * b.y - b.x * a.y
        }
        return abs(twice) / 2
    }

    static func isImperial(_ locale: Locale) -> Bool {
        locale.region.map { imperialRegions.contains($0.identifier) } ?? false
    }

    /// "850 m" or "1.24 km"; "420 ft" or "0.77 mi" for an imperial locale.
    /// `imperial` overrides the locale's choice (the spacing panel's m/ft chip).
    static func formatLength(_ metres: Double, locale: Locale = .current, imperial: Bool? = nil) -> String {
        if imperial ?? isImperial(locale) {
            let feet = metres * 3.28084
            return feet < 528 ? number(feet, 0, locale) + " ft" : number(metres / 1609.344, 2, locale) + " mi"
        }
        return metres < 1000 ? number(metres, 0, locale) + " m" : number(metres / 1000, 2, locale) + " km"
    }

    /// "420 m²", "1.25 ha" or "2.40 km²"; "4,500 ft²", "3.09 ac" or "1.20 mi²" for an imperial locale.
    static func formatArea(_ squareMetres: Double, locale: Locale = .current) -> String {
        if isImperial(locale) {
            let acres = squareMetres / 4046.8564224
            if acres < 0.1 { return number(squareMetres * 10.7639104, 0, locale) + " ft²" }
            if acres < 640 { return number(acres, 2, locale) + " ac" }
            return number(squareMetres / 2_589_988.110336, 2, locale) + " mi²"
        }
        if squareMetres < 10_000 { return number(squareMetres, 0, locale) + " m²" }
        if squareMetres < 1_000_000 { return number(squareMetres / 10_000, 2, locale) + " ha" }
        return number(squareMetres / 1_000_000, 2, locale) + " km²"
    }

    /// The size of a line or polygon in words for the bar, or nil for a point or too few vertices to measure.
    static func describe(_ kind: GeometryKind, _ vertices: [LatLon], locale: Locale = .current) -> String? {
        switch kind {
        case .point: return nil
        case .line: return vertices.count >= 2 ? formatLength(lengthMetres(vertices), locale: locale) : nil
        case .polygon: return vertices.count >= 3 ? formatArea(areaSquareMetres(vertices), locale: locale) : nil
        }
    }

    /// Formatters are costly to build and the bar asks on every vertex move, so they are kept by locale and digits.
    private static var formatters: [String: NumberFormatter] = [:]
    private static let lock = NSLock()

    private static func number(_ value: Double, _ digits: Int, _ locale: Locale) -> String {
        lock.lock()
        defer { lock.unlock() }
        let key = "\(locale.identifier)|\(digits)"
        let f: NumberFormatter
        if let cached = formatters[key] {
            f = cached
        } else {
            f = NumberFormatter()
            f.locale = locale
            f.numberStyle = .decimal
            f.minimumFractionDigits = digits
            f.maximumFractionDigits = digits
            // Java's String.format, which Android uses, rounds half up; the formatter's default is half even.
            f.roundingMode = .halfUp
            formatters[key] = f
        }
        return f.string(from: NSNumber(value: value)) ?? String(format: "%.\(digits)f", value)
    }

    private static func haversine(_ a: LatLon, _ b: LatLon) -> Double {
        let dLat = (b.lat - a.lat) * .pi / 180
        let dLon = (b.lon - a.lon) * .pi / 180
        let h = sin(dLat / 2) * sin(dLat / 2) + cos(a.lat * .pi / 180) * cos(b.lat * .pi / 180) * sin(dLon / 2) * sin(dLon / 2)
        return 2 * earthRadiusM * asin(sqrt(h))
    }
}
