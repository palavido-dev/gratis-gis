// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The maths behind "navigate to feature": how far, which way, and which heading to trust. Straight line only, no
/// routing. A port of Android's `Navigation` (the web field app uses the same rules).
enum Navigation {
    static let earthRadiusM = 6_371_008.8
    /// Walking at least this fast, the GPS course is trusted over the compass.
    static let courseMinSpeedMps = 0.8

    /// The fix to steer by: the fix unless it is older than the stale limit (signal lost, or a receiver that stopped),
    /// when a frozen position would give a confident wrong arrow.
    static func liveFix(_ fix: GpsFix?, nowElapsedMs: Int64) -> GpsFix? {
        guard let fix, fix.ageMs(nowElapsedMs) <= CaptureModel.staleAfterMs else { return nil }
        return fix
    }

    static func distanceMetres(_ a: LatLon, _ b: LatLon) -> Double {
        let dLat = radians(b.lat - a.lat), dLon = radians(b.lon - a.lon)
        let h = sin(dLat / 2) * sin(dLat / 2) + cos(radians(a.lat)) * cos(radians(b.lat)) * sin(dLon / 2) * sin(dLon / 2)
        return 2 * earthRadiusM * asin(min(1, h.squareRoot()))
    }

    /// Initial bearing from `a` to `b`, degrees clockwise from true north, 0 up to 360.
    static func bearingDegrees(_ a: LatLon, _ b: LatLon) -> Double {
        let p1 = radians(a.lat), p2 = radians(b.lat), dl = radians(b.lon - a.lon)
        let y = sin(dl) * cos(p2)
        let x = cos(p1) * sin(p2) - sin(p1) * cos(p2) * cos(dl)
        return normalize(atan2(y, x) * 180 / .pi)
    }

    static func normalize(_ deg: Double) -> Double {
        let r = deg.truncatingRemainder(dividingBy: 360)
        return (r + 360).truncatingRemainder(dividingBy: 360)
    }

    /// The shortest turn from `from` to `to`, in -180 (exclusive) to 180.
    static func signedTurn(_ from: Double, _ to: Double) -> Double {
        let d = normalize(to - from)
        return d > 180 ? d - 360 : d
    }

    /// Within this many metres of the feature counts as arrived: the fix accuracy, held between 3 and 10 m.
    static func arrivalRadiusMetres(_ accuracyM: Double?) -> Double { min(10, max(3, accuracyM ?? 0)) }

    /// The spot to walk to. A point is itself. For a line or a polygon it is the nearest point on it to `from`, so the
    /// distance counts down as the nearest part is reached, not the middle. Inside a polygon the answer is `from`
    /// itself (arrived). Nil for a shape with no coordinates.
    static func target(_ geometry: JSONValue?, from: LatLon) -> LatLon? {
        guard case .object(let o)? = geometry, case .array(let coords)? = o["coordinates"] else { return nil }
        switch o["type"]?.stringValue {
        case "Point": return position(coords)
        case "MultiPoint": return nearest(from, coords.compactMap(positionOf))
        case "LineString": return onPath(from, path(coords))
        case "MultiLineString": return nearest(from, coords.compactMap { $0.arrayValue }.compactMap { onPath(from, path($0)) })
        case "Polygon": return polygon(from, coords)
        case "MultiPolygon": return nearest(from, coords.compactMap { $0.arrayValue }.compactMap { polygon(from, $0) })
        default: return nil
        }
    }

    private static func radians(_ deg: Double) -> Double { deg * .pi / 180 }

    private static func polygon(_ from: LatLon, _ rings: [JSONValue]) -> LatLon? {
        let all: [[LatLon]] = rings.compactMap { $0.arrayValue }.map(path)
        guard let outer = all.first, !outer.isEmpty else { return nil }
        let inHole = all.dropFirst().contains { contains($0, from) }
        if contains(outer, from) && !inHole { return from }
        return nearest(from, all.compactMap { onPath(from, $0) })
    }

    private static func path(_ arr: [JSONValue]) -> [LatLon] { arr.compactMap(positionOf) }

    private static func positionOf(_ value: JSONValue) -> LatLon? { value.arrayValue.flatMap(position) }

    private static func position(_ arr: [JSONValue]) -> LatLon? {
        guard arr.count >= 2, let lon = arr[0].doubleValue, let lat = arr[1].doubleValue else { return nil }
        return LatLon(lat: lat, lon: lon)
    }

    private static func nearest(_ from: LatLon, _ pts: [LatLon]) -> LatLon? {
        pts.min { distanceMetres(from, $0) < distanceMetres(from, $1) }
    }

    private static func onPath(_ from: LatLon, _ path: [LatLon]) -> LatLon? {
        if path.isEmpty { return nil }
        if path.count == 1 { return path[0] }
        var best: LatLon?
        var bestDistance = Double.infinity
        for i in 0..<(path.count - 1) {
            let p = onSegment(from, path[i], path[i + 1])
            let d = distanceMetres(from, p)
            if d < bestDistance { best = p; bestDistance = d }
        }
        return best
    }

    /// The nearest point to `p` on the segment a to b, on a flat projection around `p`.
    private static func onSegment(_ p: LatLon, _ a: LatLon, _ b: LatLon) -> LatLon {
        let k = cos(radians(p.lat))
        let ax = (a.lon - p.lon) * k, ay = a.lat - p.lat
        let dx = (b.lon - p.lon) * k - ax, dy = (b.lat - p.lat) - ay
        let len2 = dx * dx + dy * dy
        let t = len2 == 0 ? 0 : max(0, min(1, -(ax * dx + ay * dy) / len2))
        return LatLon(lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t)
    }

    private static func contains(_ ring: [LatLon], _ p: LatLon) -> Bool {
        var inside = false
        var j = ring.count - 1
        for i in ring.indices {
            let yi = ring[i].lat, xi = ring[i].lon, yj = ring[j].lat, xj = ring[j].lon
            if (yi > p.lat) != (yj > p.lat) && p.lon < (xj - xi) * (p.lat - yi) / (yj - yi) + xi { inside.toggle() }
            j = i
        }
        return inside
    }

    enum HeadingSource: Equatable { case course, compass, none }

    struct Heading: Equatable {
        var degrees: Double?
        var source: HeadingSource
    }

    /// Compass while standing, GPS course while moving: a phone compass is thrown off by vehicles and rebar.
    static func chooseHeading(speedMps: Double?, courseDeg: Double?, compassDeg: Double?) -> Heading {
        if let speed = speedMps, speed >= courseMinSpeedMps, let course = courseDeg, course.isFinite {
            return Heading(degrees: normalize(course), source: .course)
        }
        if let compass = compassDeg, compass.isFinite { return Heading(degrees: normalize(compass), source: .compass) }
        return Heading(degrees: nil, source: .none)
    }

    /// True when the compass swung around while the person stood still: the mean step between successive readings in
    /// `samples` is over `thresholdDeg`. Needs a full window to say so.
    static func compassUnsteady(_ samples: [Double], window: Int = 20, thresholdDeg: Double = 25) -> Bool {
        guard samples.count >= window else { return false }
        let recent = Array(samples.suffix(window))
        var total = 0.0
        for i in 0..<(recent.count - 1) { total += abs(signedTurn(recent[i], recent[i + 1])) }
        return total / Double(window - 1) > thresholdDeg
    }
}

/// Everything the navigate panel shows, worked out from the receiver and the compass at one moment. Pure, so the
/// rules are tested without a screen. Mirrors the working in Android's `NavigateOverlay`.
struct NavigationState: Equatable {
    var here: LatLon?
    /// A fix is held but too old to steer by.
    var stale: Bool
    var distance: Double?
    var arrived: Bool
    /// Degrees to turn from the heading to face the target; nil without a heading or a bearing.
    var turn: Double?
    var accuracy: Double?
    /// The fix is too rough for the distance to mean much.
    var rough: Bool
    var heading: Navigation.Heading

    static func make(fix held: GpsFix?, nowElapsedMs: Int64, geometry: JSONValue?, compass: Double?) -> NavigationState {
        let fix = Navigation.liveFix(held, nowElapsedMs: nowElapsedMs)
        let here = fix.map { LatLon(lat: $0.lat, lon: $0.lon) }
        let target = here.flatMap { Navigation.target(geometry, from: $0) }
        var distance: Double?
        if let here, let target { distance = Navigation.distanceMetres(here, target) }
        var bearing: Double?
        if let here, let target, let d = distance, d > 0.5 { bearing = Navigation.bearingDegrees(here, target) }
        let heading = Navigation.chooseHeading(speedMps: fix?.speedMps, courseDeg: fix?.headingDeg, compassDeg: compass)
        let arrived = distance.map { $0 <= Navigation.arrivalRadiusMetres(fix?.accuracyM) } ?? false
        var turn: Double?
        if let bearing, let degrees = heading.degrees { turn = Navigation.signedTurn(degrees, bearing) }
        let accuracy = fix?.accuracyM
        var rough = false
        if let accuracy, let d = distance { rough = accuracy > max(10, d / 2) }
        return NavigationState(here: here, stale: held != nil && fix == nil, distance: distance, arrived: arrived, turn: turn,
                               accuracy: accuracy, rough: rough, heading: heading)
    }
}
