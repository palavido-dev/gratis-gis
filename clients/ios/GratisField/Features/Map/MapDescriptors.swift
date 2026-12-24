// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Parsing of the portal's map and basemap items, the layer order, and the cache form of a descriptor.
/// Mirrors Android's `MapDescriptors`.
enum MapDescriptors {
    /// The data-layer entries of a map item, top of the stack first, and its basemap item id. Group layers,
    /// imagery and other sources are not drawn here (they are not downloaded).
    static func parseMapItem(data: JSONValue?) -> (layers: [MapLayerRef], basemapItemId: String?) {
        guard let data else { return ([], nil) }
        let refs: [MapLayerRef] = (data["layers"]?.arrayValue ?? []).compactMap { layer in
            guard let source = layer["source"], source["kind"]?.stringValue == "data-layer",
                  let itemId = source["itemId"]?.stringValue, let key = source["layerKey"]?.stringValue else { return nil }
            return MapLayerRef(dataLayerId: itemId, layerKey: key, title: layer["title"]?.stringValue,
                               visible: layer["visible"]?.boolValue ?? true, look: lookOf(layer))
        }
        let basemap = data["basemap"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 }
        return (refs, basemap)
    }

    /// The basemaps the picker lists: each library item the app can draw, labelled by its title.
    static func basemapOptions(items: [ItemSummary], apiBase: String? = nil) -> [BasemapOption] {
        items.compactMap { item in
            let title = item.title.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !title.isEmpty, let basemap = parseBasemapItem(data: item.data, itemId: item.id, apiBase: apiBase), basemap.usable else { return nil }
            return BasemapOption(id: item.id, label: title, basemap: basemap)
        }
    }

    /// The basemap a map draws when it names none, the same choice the portal makes for the web: the seeded
    /// OpenStreetMap one, else any seeded one, else the first the app can draw. Nil when the library has none.
    static func defaultBasemapItem(items: [ItemSummary], apiBase: String? = nil) -> (id: String, basemap: OnlineBasemap)? {
        let drawable: [(id: String, seededKey: String?, basemap: OnlineBasemap)] = items.compactMap { item in
            guard let b = parseBasemapItem(data: item.data, itemId: item.id, apiBase: apiBase), b.usable else { return nil }
            return (item.id, item.data?["seededKey"]?.stringValue, b)
        }
        let pick = drawable.first { $0.seededKey == "osm" } ?? drawable.first { $0.seededKey != nil } ?? drawable.first
        return pick.map { ($0.id, $0.basemap) }
    }

    /// The portal's absolute copy of a hosted style, or nil when `stored` is already absolute or cannot be served.
    static func nativeStyleUrl(stored: String, itemId: String?, apiBase: String?) -> String? {
        guard let itemId, !itemId.isEmpty, let apiBase, !apiBase.trimmingCharacters(in: .whitespaces).isEmpty,
              stored.hasPrefix("/"), !stored.hasPrefix("//") else { return nil }
        return "\(apiBase.trimmingCharacters(in: .whitespaces).trimmingTrailingSlashes())/basemaps/\(itemId)/native-style"
    }

    /// A zoom level the portal sent, or nil when it is missing, not a whole number, or not a sane level.
    static func zoomLevel(_ v: JSONValue?) -> Int? {
        guard case .number(let d)? = v, d == d.rounded(), d >= 0, d <= 24 else { return nil }
        return Int(d)
    }

    /// The basemap item's `data` as a raster template or a style URL. A keyed basemap draws only from the copy
    /// the server filled the key into. WMS is not drawn yet: that returns nil, and the map falls back to
    /// "no basemap here" rather than guessing.
    static func parseBasemapItem(data: JSONValue?, itemId: String? = nil, apiBase: String? = nil) -> OnlineBasemap? {
        guard let data else { return nil }
        let keyed: Bool = { if let k = data["keyed"], k != .null { return true } else { return false } }()
        let attribution = data["attribution"]?.stringValue.map(stripTags)
        switch data["kind"]?.stringValue {
        case "tile-url":
            guard let url = keyed ? data["resolvedTileUrl"]?.stringValue : data["tileUrl"]?.stringValue else { return nil }
            // Archive URLs the portal itself would read with its pmtiles protocol are not a tile template.
            if url.hasPrefix("pmtiles://") || url.hasPrefix("cog://") { return nil }
            return OnlineBasemap(tileUrl: url, styleUrl: nil, attribution: attribution, maxZoom: zoomLevel(data["imageryMaxZoom"]))
        case "style-url":
            guard let stored = keyed ? data["resolvedStyleUrl"]?.stringValue : data["styleUrl"]?.stringValue else { return nil }
            // A style kept with addresses relative to the portal is served again by the portal with them made
            // absolute: the map library loads each address as written and cannot resolve those. The address is
            // built from the app's own API address, the one the sign-in is sent to.
            let url = nativeStyleUrl(stored: stored, itemId: itemId, apiBase: apiBase) ?? stored
            return OnlineBasemap(tileUrl: nil, styleUrl: url, attribution: attribution)
        default:
            return nil
        }
    }

    /// The layers to draw, in render order (top first). Map entries come first in the web map's order, then any
    /// layer the device holds that the map no longer lists, so nothing downloaded goes missing. A layer without
    /// geometry (a table) is dropped. Each layer takes its colour from its place among the drawn ones.
    static func orderLayers(refs: [MapLayerRef], local: [LocalLayer]) -> [MapLayerSpec] {
        var byKey: [String: LocalLayer] = [:]
        for l in local { byKey["\(l.dataLayerId)/\(l.layerKey)"] = l }
        var used = Set<String>()
        var ordered: [(layer: LocalLayer, title: String?, visible: Bool, look: JSONValue?)] = []
        for ref in refs {
            let key = "\(ref.dataLayerId)/\(ref.layerKey)"
            guard let layer = byKey[key], used.insert(key).inserted else { continue }
            ordered.append((layer, ref.title, ref.visible, ref.look))
        }
        for layer in local.sorted(by: { $0.label < $1.label }) {
            if used.insert("\(layer.dataLayerId)/\(layer.layerKey)").inserted { ordered.append((layer, nil, true, nil)) }
        }
        var colorIndex = 0
        var out: [MapLayerSpec] = []
        for entry in ordered {
            guard let kind = GeometryKind(entry.layer.geometryType) else { continue }
            let color = LayerStyle.color(for: colorIndex)
            colorIndex += 1
            // A blank title (spaces only) falls back to the layer's label, as on Android.
            let title = entry.title.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 } ?? entry.layer.label
            out.append(MapLayerSpec(dataLayerId: entry.layer.dataLayerId, layerKey: entry.layer.layerKey, title: title,
                                    kind: kind, visible: entry.visible, color: color, look: entry.look))
        }
        return out
    }

    /// Cache form of a descriptor, written whenever it is fetched online.
    static func encode(_ d: MapDescriptor) -> String {
        func basemap(_ b: OnlineBasemap) -> JSONValue {
            var o: [String: JSONValue] = [:]
            if let v = b.tileUrl { o["tileUrl"] = .string(v) }
            if let v = b.styleUrl { o["styleUrl"] = .string(v) }
            if let v = b.attribution { o["attribution"] = .string(v) }
            if let v = b.maxZoom { o["maxZoom"] = .number(Double(v)) }
            return .object(o)
        }
        var root: [String: JSONValue] = [:]
        root["layers"] = .array(d.layers.map { l in
            var o: [String: JSONValue] = ["dataLayerId": .string(l.dataLayerId), "layerKey": .string(l.layerKey), "visible": .bool(l.visible)]
            if let t = l.title { o["title"] = .string(t) }
            if let look = l.look { o["look"] = look }
            return .object(o)
        })
        if let id = d.basemapItemId { root["basemapItemId"] = .string(id) }
        if let b = d.basemap { root["basemap"] = basemap(b) }
        root["options"] = .array(d.options.map { .object(["id": .string($0.id), "label": .string($0.label), "basemap": basemap($0.basemap)]) })
        return JSONValue.object(root).jsonString
    }

    static func decode(_ root: JSONValue) -> MapDescriptor {
        func basemap(_ o: JSONValue?) -> OnlineBasemap? {
            guard let o, o.objectValue != nil else { return nil }
            return OnlineBasemap(tileUrl: o["tileUrl"]?.stringValue, styleUrl: o["styleUrl"]?.stringValue, attribution: o["attribution"]?.stringValue, maxZoom: zoomLevel(o["maxZoom"]))
        }
        let layers: [MapLayerRef] = (root["layers"]?.arrayValue ?? []).compactMap { o in
            guard let id = o["dataLayerId"]?.stringValue, let key = o["layerKey"]?.stringValue else { return nil }
            return MapLayerRef(dataLayerId: id, layerKey: key, title: o["title"]?.stringValue, visible: o["visible"]?.boolValue ?? true, look: o["look"])
        }
        let options: [BasemapOption] = (root["options"]?.arrayValue ?? []).compactMap { o in
            guard let id = o["id"]?.stringValue, let label = o["label"]?.stringValue, let b = basemap(o["basemap"]) else { return nil }
            return BasemapOption(id: id, label: label, basemap: b)
        }
        return MapDescriptor(layers: layers, basemapItemId: root["basemapItemId"]?.stringValue, basemap: basemap(root["basemap"]), options: options)
    }

    /// The parts of a map layer that say how it looks. Nil when none are there.
    private static func lookOf(_ layer: JSONValue) -> JSONValue? {
        var keep: [String: JSONValue] = [:]
        for k in ["style", "renderer", "opacity", "scale", "labels"] {
            if let v = layer[k], v != .null { keep[k] = v }
        }
        return keep.isEmpty ? nil : .object(keep)
    }

    private static func stripTags(_ html: String) -> String {
        html.replacingOccurrences(of: "<[^>]*>", with: "", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// The box `[west, south, east, north]` around a set of GeoJSON features, or nil.
enum GeoBounds {
    static func ofFeatures(_ features: [JSONValue]) -> [Double]? {
        var w = Double.infinity, s = Double.infinity, e = -Double.infinity, n = -Double.infinity
        func visit(_ el: JSONValue?) {
            guard let arr = el?.arrayValue else { return }
            if let lon = arr.first?.doubleValue {
                if let lat = arr.count > 1 ? arr[1].doubleValue : nil {
                    w = min(w, lon); e = max(e, lon); s = min(s, lat); n = max(n, lat)
                }
            } else {
                for item in arr { visit(item) }
            }
        }
        for f in features { visit(f["geometry"]?["coordinates"]) }
        return (w.isFinite && s.isFinite && e.isFinite && n.isFinite) ? [w, s, e, n] : nil
    }
}

/// MapLibre style documents for the basemaps, as plain JSON text. The feature layers are not here: the view adds
/// them after the style loads, so a basemap swap never touches their data.
enum BasemapStyles {
    /// Source id of the basemap, whatever its kind.
    static let sourceId = "gg-basemap"
    private static let background = "#e8e6df"

    /// A prepared package: a Protomaps-schema vector archive read straight from app storage. The
    /// `pmtiles://file://` prefix is MapLibre Native's own local-archive form (the path is absolute, so it
    /// ends up as `file:///...`). No glyphs are declared unless the caller passes the portal's font address (for the feature layers' labels).
    static func offline(_ pkg: PackageExtent, glyphs: String? = nil) -> String {
        if pkg.isRaster {
            // An imagery package: raster tiles read straight from the PMTiles file.
            return style(sources: [sourceId: .object([
                "type": .string("raster"),
                "url": .string("pmtiles://file://\(pkg.filePath)"),
                "tileSize": .number(256),
            ])], layers: [
                backgroundLayer(),
                .object(["id": .string("gg-basemap-raster"), "type": .string("raster"), "source": .string(sourceId)]),
            ], glyphs: glyphs)
        }
        var layers: [JSONValue] = [
            backgroundLayer(),
            fill("earth", "earth", "#ece9e0"),
            fill("landuse", "landuse", "#dfe8d3"),
            fill("natural", "natural", "#d6e3c8"),
            fill("water", "water", "#a9cfe8"),
            fill("buildings", "buildings", "#d9d4c7"),
        ]
        for name in ["roads", "transportation"] {
            layers.append(line("\(name)-casing", name, "#c3bdab", 3.5))
            layers.append(line("\(name)-fill", name, "#ffffff", 2.0))
        }
        return style(sources: [sourceId: .object([
            "type": .string("vector"),
            "url": .string("pmtiles://file://\(pkg.filePath)"),
            "attribution": .string("© OpenStreetMap contributors, © Protomaps"),
        ])], layers: layers, glyphs: glyphs)
    }

    /// The web map's basemap as a raster tile template.
    static func onlineRaster(_ b: OnlineBasemap, glyphs: String? = nil) -> String {
        var source: [String: JSONValue] = ["type": .string("raster"), "tiles": .array([.string(b.tileUrl ?? "")]), "tileSize": .number(256)]
        if let a = b.attribution, !a.trimmingCharacters(in: .whitespaces).isEmpty { source["attribution"] = .string(a) }
        // Past this level the map stretches the last tile instead of asking for ones that do not exist.
        if let z = b.maxZoom { source["maxzoom"] = .number(Double(z)) }
        return style(sources: [sourceId: .object(source)], layers: [
            backgroundLayer(),
            .object(["id": .string("gg-basemap-raster"), "type": .string("raster"), "source": .string(sourceId)]),
        ], glyphs: glyphs)
    }

    /// No basemap: a plain background, so the layers still read.
    static func blank(glyphs: String? = nil) -> String { style(sources: [:], layers: [backgroundLayer()], glyphs: glyphs) }

    private static func style(sources: [String: JSONValue], layers: [JSONValue], glyphs: String? = nil) -> String {
        var root: [String: JSONValue] = ["version": .number(8), "sources": .object(sources), "layers": .array(layers)]
        // Only when the feature layers have labels to draw: the font server is the portal's own.
        if let glyphs { root["glyphs"] = .string(glyphs) }
        return JSONValue.object(root).jsonString
    }

    private static func backgroundLayer() -> JSONValue {
        .object(["id": .string("gg-background"), "type": .string("background"),
                 "paint": .object(["background-color": .string(background)])])
    }

    private static func fill(_ id: String, _ sourceLayer: String, _ color: String) -> JSONValue {
        .object(["id": .string("gg-\(id)"), "type": .string("fill"), "source": .string(sourceId),
                 "source-layer": .string(sourceLayer), "paint": .object(["fill-color": .string(color)])])
    }

    private static func line(_ id: String, _ sourceLayer: String, _ color: String, _ width: Double) -> JSONValue {
        .object(["id": .string("gg-\(id)"), "type": .string("line"), "source": .string(sourceId), "source-layer": .string(sourceLayer),
                 "layout": .object(["line-cap": .string("round"), "line-join": .string("round")]),
                 "paint": .object(["line-color": .string(color), "line-width": .number(width)])])
    }
}
