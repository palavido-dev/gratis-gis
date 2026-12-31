// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// A route answered on a form: numbered stops and one way of travelling, the same answer as the web form
/// (`{ waypoints: [[lon, lat], ...], profile }`, packages/form-schema map-answers.ts). The road line between the stops, its
/// distance and time and the state of the line belong to the portal: a phone never writes them. Until the portal has drawn
/// the road, the phone shows a straight dotted line between the stops. Mirrors Android's `RouteAnswer`.
enum RouteAnswer {
    static let minStops = 2
    static let maxStops = 10
    /// Two stops in a row closer than this are the same place (form-schema MIN_ROUTE_STOP_GAP_M).
    static let minGapM = 5.0
    /// The ways of travelling the portal can route, in the order they are offered.
    static let profiles = ["auto", "pedestrian", "bicycle"]

    /// What the portal says about the line of a stored route.
    enum LineState { case pending, engine, straight }

    /// The portal's figures for a drawn road line.
    struct Road: Equatable {
        var meters: Double
        var seconds: Double
    }

    /// The stops and travel mode of an answer, with what the portal stored beside them.
    struct Route: Equatable {
        var stops: [LatLon]
        var profile: String
        var state: LineState?
        var road: Road?
        var line: [LatLon]?
    }

    enum Problem: Equatable { case tooFew, tooMany, samePlace }

    /// Older forms say driving, walking, cycling; they mean auto, pedestrian, bicycle. Anything else is not a mode.
    static func profileOf(_ raw: String?) -> String? {
        switch raw {
        case "auto", "driving": return "auto"
        case "pedestrian", "walking": return "pedestrian"
        case "bicycle", "cycling": return "bicycle"
        default: return nil
        }
    }

    /// The most stops a question allows (its own limit can only lower the portal's).
    static func maxFor(_ questionMax: Int?) -> Int { min(max(questionMax ?? maxStops, minStops), maxStops) }

    /// The fewest stops a question needs.
    static func minFor(_ questionMin: Int?, max limit: Int) -> Int { min(max(questionMin ?? minStops, minStops), limit) }

    /// The ways of travelling to offer: the question's own list, else all of them.
    static func offered(_ own: [String]) -> [String] {
        var out: [String] = []
        for raw in own {
            if let p = profileOf(raw), profiles.contains(p), !out.contains(p) { out.append(p) }
        }
        return out.isEmpty ? profiles : out
    }

    /// The way of travelling a new route starts with: the question's, if it is offered, else the first offered.
    static func startProfile(_ questionProfile: String?, offered: [String]) -> String {
        if let p = profileOf(questionProfile), offered.contains(p) { return p }
        return offered[0]
    }

    private static func coordinate(_ value: JSONValue) -> LatLon? {
        guard case .array(let c) = value, c.count >= 2, case .number(let lon) = c[0], case .number(let lat) = c[1],
              lon.isFinite, lat.isFinite, lat >= -90, lat <= 90, lon >= -180, lon <= 180 else { return nil }
        return LatLon(lat: lat, lon: lon)
    }

    /// The stops and mode a stored `answer` holds, or nil when it holds no usable stops.
    static func read(_ answer: JSONValue?) -> Route? {
        guard case .object(let obj)? = answer, case .array(let raw)? = obj["waypoints"] else { return nil }
        var stops: [LatLon] = []
        for item in raw {
            guard let stop = coordinate(item) else { return nil }
            stops.append(stop)
        }
        if stops.isEmpty { return nil }
        var profile = "auto"
        if case .string(let p)? = obj["profile"], let mode = profileOf(p) { profile = mode }
        var state: LineState?
        if case .string(let s)? = obj["routeState"] {
            switch s {
            case "pending": state = .pending
            case "engine": state = .engine
            case "straight": state = .straight
            default: break
            }
        }
        var road: Road?
        if state == .engine, case .number(let meters)? = obj["distanceMeters"], case .number(let seconds)? = obj["durationSec"],
           meters.isFinite, seconds.isFinite, meters >= 0, seconds >= 0 {
            road = Road(meters: meters, seconds: seconds)
        }
        // The road the portal drew, to show as it is: only an engine line that holds at least two readable points.
        var line: [LatLon]?
        if road != nil, case .object(let geometry)? = obj["geometry"], case .array(let points)? = geometry["coordinates"] {
            let read = points.compactMap(coordinate)
            if read.count >= 2 { line = read }
        }
        return Route(stops: stops, profile: profile, state: state, road: road, line: line)
    }

    /// The answer to send: only the stops (seven decimals) and the way of travelling. Nothing the portal owns.
    static func answer(stops: [LatLon], profile: String) -> JSONValue {
        .object([
            "waypoints": .array(stops.map { .array([.number(round7(ShapeAnswer.wrapLon($0.lon))), .number(round7($0.lat))]) }),
            "profile": .string(profile),
        ])
    }

    /// Whether a stored answer holds exactly these stops and this mode (the portal's line then stays as it is).
    static func sameAs(_ stored: Route?, stops: [LatLon], profile: String) -> Bool {
        guard let stored, stored.profile == profile, stored.stops.count == stops.count else { return false }
        return zip(stored.stops, stops).allSatisfy { a, b in
            round7(a.lat) == round7(b.lat) && round7(ShapeAnswer.wrapLon(a.lon)) == round7(ShapeAnswer.wrapLon(b.lon))
        }
    }

    /// Why `stops` cannot be sent yet, or nil: the same rules as the portal's (form-schema `routeProblem`).
    static func problem(_ stops: [LatLon], min lowest: Int, max highest: Int) -> Problem? {
        if stops.count < lowest { return .tooFew }
        if stops.count > highest { return .tooMany }
        for i in 1..<max(stops.count, 1) where Measure.lengthMetres([stops[i - 1], stops[i]]) < minGapM { return .samePlace }
        return nil
    }

    /// The straight-line length of the stops in order, in metres.
    static func straightMeters(_ stops: [LatLon]) -> Double { stops.count < 2 ? 0 : Measure.lengthMetres(stops) }

    /// Hours and minutes for a drawn road's time, to whole minutes and at least one.
    static func time(_ seconds: Double) -> (hours: Int, minutes: Int) {
        let total = max(1, Int((seconds / 60).rounded()))
        return (total / 60, total % 60)
    }

    /// "12 min" or "1 h 5 min".
    static func timeText(_ seconds: Double) -> String {
        let t = time(seconds)
        return t.hours > 0 ? String(format: String(localized: "route_hours"), t.hours, t.minutes) : String(format: String(localized: "route_minutes"), t.minutes)
    }

    /// Moves the stop at `from` to `to` (both in range); the others keep their order.
    static func move(_ stops: [LatLon], from: Int, to: Int) -> [LatLon] {
        guard stops.indices.contains(from), stops.indices.contains(to), from != to else { return stops }
        var list = stops
        list.insert(list.remove(at: from), at: to)
        return list
    }

    /// What the map draws: the road when there is one (solid), else a dotted straight line, and a dot per stop with the
    /// selected one ringed.
    static func sketchJSON(_ stops: [LatLon], road: [LatLon]?, selected: Int?) -> String {
        if stops.isEmpty { return CaptureSketch.empty }
        func pos(_ p: LatLon) -> JSONValue { .array([.number(p.lon), .number(p.lat)]) }
        func feature(_ geometry: JSONValue, _ props: [String: JSONValue]) -> JSONValue {
            .object(["type": .string("Feature"), "properties": .object(props), "geometry": geometry])
        }
        var features: [JSONValue] = []
        if let road, road.count >= 2 {
            features.append(feature(.object(["type": .string("LineString"), "coordinates": .array(road.map(pos))]), ["last": .bool(false)]))
        } else if stops.count >= 2 {
            features.append(feature(.object(["type": .string("LineString"), "coordinates": .array(stops.map(pos))]), ["last": .bool(false), "dashed": .bool(true)]))
        }
        for (i, s) in stops.enumerated() {
            features.append(feature(.object(["type": .string("Point"), "coordinates": pos(s)]), ["last": .bool(i == selected)]))
        }
        return JSONValue.object(["type": .string("FeatureCollection"), "features": .array(features)]).jsonString
    }

    /// "Route, 3 stops, 4.2 km" for an answer of a route question; nil when it holds no usable stops.
    static func describe(_ answer: JSONValue?, locale: Locale = .current) -> String? {
        guard let route = read(answer) else { return nil }
        let length = Measure.formatLength(route.road?.meters ?? straightMeters(route.stops), locale: locale)
        return String(format: String(localized: "route_words"), route.stops.count) + ", " + length
    }

    private static func round7(_ v: Double) -> Double { (v * 1e7).rounded() / 1e7 }
}
