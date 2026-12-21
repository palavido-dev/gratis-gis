// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The ways to trace. The raw value is the name the engine uses.
enum TraceMode: String, CaseIterable, Equatable {
    case shutOff = "isolate"
    case connected
    case upstream
    case downstream
}

/// A valve in an answer: where it is.
struct TraceValve: Equatable {
    let id: String
    let lon: Double
    let lat: Double
}

/// Something to check before a crew goes out. `lon` and `lat` are where the valve is, when the engine said.
enum TraceWarning: Equatable {
    case ambiguous(valveId: String, lon: Double?, lat: Double?)
    case endOfLineGap(valveId: String, distance: Double, lon: Double?, lat: Double?)

    var valveId: String {
        switch self {
        case .ambiguous(let id, _, _), .endOfLineGap(let id, _, _, _): return id
        }
    }
    var lon: Double? {
        switch self {
        case .ambiguous(_, let lon, _), .endOfLineGap(_, _, let lon, _): return lon
        }
    }
    var lat: Double? {
        switch self {
        case .ambiguous(_, _, let lat), .endOfLineGap(_, _, _, let lat): return lat
        }
    }
}

struct TraceFound: Equatable {
    let mode: TraceMode
    let pipeCount: Int
    let lengthMetres: Double
    let toClose: [TraceValve]
    let widenedAcross: [TraceValve]
    let alreadyClosed: [TraceValve]
    let endOfLine: [TraceValve]
    let warnings: [TraceWarning]
    /// GeoJSON text of the stretches of pipe in the answer.
    let highlight: String

    /// What a valve is called to the crew: its own name when the data has one, else its number, which stays the same
    /// for as long as the same spot is worked (see `nextValveNumbers`), with the kind of valve in front.
    /// A valve with no number (a warning about one just off the answer) is plain "A valve".
    func valveName(_ id: String, labels: [String: String], numbers: [String: Int]) -> String {
        if let label = labels[id] { return label }
        guard let n = numbers[id] else { return String(localized: "network_a_valve") }
        let key: String
        if toClose.contains(where: { $0.id == id }) { key = "network_valve_number" }
        else if endOfLine.contains(where: { $0.id == id }) { key = "network_end_valve_number" }
        else if widenedAcross.contains(where: { $0.id == id }) { key = "network_stuck_valve_number" }
        else if alreadyClosed.contains(where: { $0.id == id }) { key = "network_closed_valve_number" }
        else { return String(localized: "network_a_valve") }
        return String(format: String(localized: String.LocalizationValue(key)), n)
    }

    /// Where a valve is, from any list or from a warning about it.
    func valve(_ id: String) -> TraceValve? {
        if let v = (toClose + widenedAcross + alreadyClosed + endOfLine).first(where: { $0.id == id }) { return v }
        if let w = warnings.first(where: { $0.valveId == id }), let lon = w.lon, let lat = w.lat { return TraceValve(id: id, lon: lon, lat: lat) }
        return nil
    }
}

enum TraceOutcome: Equatable {
    case found(TraceFound)
    /// Nothing to trace from that spot: no pipe within reach.
    case noPipe
    /// The engine could not answer (a water network asked for a direction, or an unknown pipe).
    case failed
}

/// The request the engine takes for a tap at `lat`, `lon`. `reachMetres` is how far from the tap a pipe may be.
func traceRequest(mode: TraceMode, lat: Double, lon: Double, reachMetres: Double? = nil, brokenValves: [String] = []) -> JSONValue {
    var request: [String: JSONValue] = [
        "kind": .string(mode.rawValue),
        "at": .object(["point": .object(["lon": .number(lon), "lat": .number(lat)])]),
    ]
    if let reachMetres { request["reach"] = .number(reachMetres) }
    if !brokenValves.isEmpty { request["brokenValves"] = .array(brokenValves.map { .string($0) }) }
    return .object(request)
}

/// Turn the engine's answer for a trace into what the screen shows.
func parseTrace(mode: TraceMode, answer: JSONValue) -> TraceOutcome {
    guard case .object = answer else { return .failed }
    guard case .bool(true)? = answer["ok"] else {
        return answer["reason"]?.stringValue == "noPipeNearby" ? .noPipe : .failed
    }
    guard let r = answer["result"], case .object = r else { return .failed }
    func number(_ v: JSONValue?) -> Double? { if case .number(let n)? = v { return n } else { return nil } }
    func valves(_ key: String) -> [TraceValve] {
        guard case .array(let items)? = r[key] else { return [] }
        return items.compactMap { item in
            guard let id = item["id"]?.stringValue, let lon = number(item["lon"]), let lat = number(item["lat"]) else { return nil }
            return TraceValve(id: id, lon: lon, lat: lat)
        }
    }
    var warnings: [TraceWarning] = []
    if case .array(let items)? = r["warnings"] {
        for item in items {
            guard let id = item["valveId"]?.stringValue else { continue }
            let lon = number(item["lon"]), lat = number(item["lat"])
            switch item["kind"]?.stringValue {
            case "ambiguousValve"?: warnings.append(.ambiguous(valveId: id, lon: lon, lat: lat))
            case "endOfLineGap"?: warnings.append(.endOfLineGap(valveId: id, distance: number(item["distance"]) ?? 0, lon: lon, lat: lat))
            default: break
            }
        }
    }
    var pipeCount = 0
    if case .array(let ids)? = r["pipeIds"] { pipeCount = ids.count }
    return .found(TraceFound(
        mode: mode, pipeCount: pipeCount, lengthMetres: number(r["lengthMetres"]) ?? 0,
        toClose: valves("valvesToClose"), widenedAcross: valves("widenedAcross"), alreadyClosed: valves("alreadyClosed"),
        endOfLine: valves("endOfLine"), warnings: warnings, highlight: r["highlight"]?.jsonString ?? "{}"))
}

/// What the map draws for one network: its pipes and valves as GeoJSON text, read from the copy saved on the phone.
/// Only the id goes into each feature, so a big network stays small in memory.
struct NetworkGeometry {
    let pipes: String
    let valves: String
    /// West, south, east, north in degrees, or nil when the network has no drawable pipes.
    let bounds: [Double]?
    /// Valve id to its name from the label field, when the network has one.
    let valveLabels: [String: String]

    static func read(url: URL, valveLabelField: String?) async throws -> NetworkGeometry {
        var pipes = "{\"type\":\"FeatureCollection\",\"features\":["
        var valves = "{\"type\":\"FeatureCollection\",\"features\":["
        var labels: [String: String] = [:]
        var firstPipe = true, firstValve = true
        var box = [Double.greatestFiniteMagnitude, Double.greatestFiniteMagnitude, -Double.greatestFiniteMagnitude, -Double.greatestFiniteMagnitude]
        try await NDJSONFile.forEachLine(in: url) { line in
            guard line.hasPrefix("{\"layer\""), let doc = JSONValue.parse(line),
                  let layer = doc["layer"]?.stringValue, layer == "pipes" || layer == "valves",
                  case .array(let features)? = doc["features"] else { return }
            for feature in features {
                guard let id = feature["id"]?.stringValue, let geometry = feature["geometry"],
                      extend(&box, geometry["coordinates"]) else { continue }
                let text = "{\"type\":\"Feature\",\"geometry\":\(geometry.jsonString),\"properties\":{\"id\":\(JSONValue.string(id).jsonString)}}"
                if layer == "pipes" {
                    if !firstPipe { pipes += "," }
                    firstPipe = false
                    pipes += text
                } else {
                    if !firstValve { valves += "," }
                    firstValve = false
                    valves += text
                    if let field = valveLabelField, let name = feature["properties"]?[field]?.stringValue {
                        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !trimmed.isEmpty { labels[id] = trimmed }
                    }
                }
            }
        }
        pipes += "]}"
        valves += "]}"
        let ok = box[0] <= box[2] && box[1] <= box[3]
        return NetworkGeometry(pipes: pipes, valves: valves, bounds: ok ? box : nil, valveLabels: labels)
    }

    /// Grow `box` by every position in a GeoJSON coordinates value. False if there was none.
    private static func extend(_ box: inout [Double], _ coordinates: JSONValue?) -> Bool {
        guard case .array(let items)? = coordinates, let first = items.first else { return false }
        if case .number = first {
            guard case .number(let lon)? = items.first, items.count > 1, case .number(let lat) = items[1] else { return false }
            box[0] = min(box[0], lon); box[1] = min(box[1], lat); box[2] = max(box[2], lon); box[3] = max(box[3], lat)
            return true
        }
        var any = false
        for child in items {
            if extend(&box, child) { any = true }
        }
        return any
    }
}

/// The number each valve has for the crew, kept steady while the same spot is worked. A valve keeps its number when
/// another is marked "will not turn" and the answer changes (it may move to another list, but "valve 3" is still the
/// same valve); valves seen for the first time take the next free numbers, in list order. Start again from an empty
/// map for a new spot or a different kind of trace.
func nextValveNumbers(_ previous: [String: Int], _ f: TraceFound) -> [String: Int] {
    var out = previous
    var n = out.values.max() ?? 0
    for list in [f.toClose, f.endOfLine, f.widenedAcross, f.alreadyClosed] {
        for v in list where out[v.id] == nil {
            n += 1
            out[v.id] = n
        }
    }
    return out
}
