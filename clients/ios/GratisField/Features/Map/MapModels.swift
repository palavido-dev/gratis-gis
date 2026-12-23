// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The map's data types and rules. Mirrors Android's feature/map (MapModel.kt, BasemapSelection.kt,
/// LayerStyle.kt) so both apps draw the same collection the same way. Pure Swift: tested without MapLibre.

/// A WGS84 position.
struct LatLon: Equatable, Codable {
    var lat: Double
    var lon: Double
}

/// The three drawing kinds the map knows. Table sublayers have none and are not drawn.
enum GeometryKind: Equatable {
    case point, line, polygon

    /// From a layer's GeoJSON geometry type or the web's `point|line|polygon`; nil for a table.
    init?(_ raw: String?) {
        switch raw?.lowercased() {
        case "point", "multipoint": self = .point
        case "line", "linestring", "multilinestring", "polyline": self = .line
        case "polygon", "multipolygon": self = .polygon
        default: return nil
        }
    }
}

/// One feature under a tap on the map: which layer it is on and which feature, and how to name it in a list.
struct TapHit: Identifiable, Equatable {
    var layerId: String
    var globalId: String
    var layerTitle: String
    /// The feature's own name or title, when it has one.
    var label: String?
    /// The first answers under the name ("Species: Eastern redbud"), read from the record so two features of one
    /// layer can be told apart; empty when the record could not be read.
    var extras: [String] = []
    /// How the record itself is drawn (a class colour), once its record is read; until then `color` stands in.
    var symbol: RecordSymbol?
    /// Its record has been read (or could not be), so scrolling back to the row reads nothing again.
    var named = false
    /// Its shape, once the record is read: what Zoom fits the map to and Navigate walks to.
    var geometry: JSONValue?
    var color: String
    var id: String { "\(layerId)|\(globalId)" }
}

/// The plain default look of a layer: one colour per layer from a fixed palette, a size per geometry kind.
enum LayerStyle {
    static let palette = ["#3b7a57", "#2563eb", "#c2410c", "#7c3aed", "#0f766e", "#b45309"]
    /// A 15 px marker with a 2.5 px white edge.
    static let pointRadius = 7.5
    static let pointStroke = 2.5
    static let lineWidth = 3.0
    static let polygonFillOpacity = 0.25
    static let polygonOutlineWidth = 2.0
    static let strokeColor = "#ffffff"

    static func color(for index: Int) -> String {
        let n = palette.count
        return palette[((index % n) + n) % n]
    }
}

/// One entry of the web map's `data.layers` that points at a data layer.
struct MapLayerRef: Equatable {
    var dataLayerId: String
    var layerKey: String
    var title: String?
    var visible: Bool
    /// The web map's own look for the layer (`style`, `renderer`, `opacity`, `scale`), verbatim, so it
    /// survives the cache. Drawn by a later slice; kept now so the cache does not have to change.
    var look: JSONValue?
}

/// The web map's basemap, reduced to what the map needs: a raster tile template or a style document URL.
struct OnlineBasemap: Equatable {
    var tileUrl: String?
    var styleUrl: String?
    var attribution: String?
    /// Deepest zoom level the raster imagery holds, when the portal says (`imageryMaxZoom`). Set as the source's
    /// max zoom so the map stretches the last level when zoomed further in, instead of asking for tiles that do
    /// not exist and drawing nothing. Nil from an older portal: the source then has no limit, as before.
    var maxZoom: Int? = nil

    var usable: Bool { !(tileUrl ?? "").isEmpty || !(styleUrl ?? "").isEmpty }
}

/// One basemap the portal offers, as the picker lists it.
struct BasemapOption: Equatable {
    var id: String
    var label: String
    var basemap: OnlineBasemap
}

/// What the map item says, reduced to what the app draws.
struct MapDescriptor: Equatable {
    /// Top of the render stack first, as the web map stores them.
    var layers: [MapLayerRef]
    var basemapItemId: String?
    var basemap: OnlineBasemap?
    var options: [BasemapOption] = []
}

/// A layer the device holds, as the map sees it (from `LayerRecord`).
struct LocalLayer: Equatable {
    var dataLayerId: String
    var layerKey: String
    var label: String
    var geometryType: String?
}

/// One layer to draw, in render order.
struct MapLayerSpec: Equatable {
    var dataLayerId: String
    var layerKey: String
    var title: String
    var kind: GeometryKind
    var visible: Bool
    var color: String
    var look: JSONValue?
    /// How the web map draws the layer; the plain look of `color` when it does not say.
    var paint: LayerPaint

    init(dataLayerId: String, layerKey: String, title: String, kind: GeometryKind, visible: Bool, color: String, look: JSONValue?) {
        self.dataLayerId = dataLayerId
        self.layerKey = layerKey
        self.title = title
        self.kind = kind
        self.visible = visible
        self.color = color
        self.look = look
        var paint = look.flatMap(WebMapStyles.parse) ?? .plain(color)
        paint.labels = look.flatMap(WebMapStyles.parseLabels)
        self.paint = paint
    }

    /// Stable id of the layer on this collection.
    var id: String { "\(dataLayerId)/\(layerKey)" }
    var sourceId: String { "gg-src:\(id)" }
    var fillId: String { "gg-fill:\(id)" }
    var outlineId: String { "gg-outline:\(id)" }
    var lineId: String { "gg-line:\(id)" }
    var circleId: String { "gg-circle:\(id)" }
    var labelId: String { "gg-label:\(id)" }
    var labelPointId: String { "gg-label-pt:\(id)" }

    /// Every layer a visibility toggle flips: the geometry and the text labels over it. Labels are not part of
    /// `styleLayerIds`, so a tap never lands on a label; a layer without labels simply has no such id.
    var visibilityLayerIds: [String] { styleLayerIds + [labelId, labelPointId] }

    /// Every MapLibre layer id this spec adds, for visibility and queries.
    var styleLayerIds: [String] {
        switch kind {
        case .point: return [circleId]
        case .line: return [lineId]
        case .polygon: return [fillId, outlineId]
        }
    }
}

/// One prepared offline basemap on the device and the box it covers.
struct PackageExtent: Equatable {
    var areaId: String
    var areaName: String
    /// Absolute path of the .pmtiles file, resolved from the stored relative path at load time.
    var filePath: String
    /// west, south, east, north.
    var bbox: [Double]
    var minZoom: Int
    var maxZoom: Int
    /// The basemap item this was built from; nil is the default streets map (vector tiles).
    var basemapId: String? = nil
    var basemapName: String? = nil

    /// Imagery packages hold raster tiles; the streets package holds vector tiles.
    var isRaster: Bool { basemapId != nil }

    func contains(_ p: LatLon) -> Bool {
        bbox.count == 4 && p.lon >= bbox[0] && p.lon <= bbox[2] && p.lat >= bbox[1] && p.lat <= bbox[3]
    }
}

/// What the map draws underneath the layers right now.
enum BasemapChoice: Equatable {
    case online(OnlineBasemap)
    case offline(PackageExtent)
    /// Offline (or no usable online basemap) and nothing prepared covers the view.
    case noBasemapHere

    /// A short stable key, so a view can tell whether the style needs to change.
    var key: String {
        switch self {
        case .online(let b): return "online:\(b.styleUrl ?? b.tileUrl ?? "")"
        case .offline(let p): return "offline:\(p.areaId):\(p.filePath)"
        case .noBasemapHere: return "none"
        }
    }
}

/// Which basemap to draw. Rules, in order:
///
/// 0. One the person picked in the layers sheet, while online.
/// 1. A prepared package whose box holds the view centre wins, online or not. It is the one that keeps
///    working when the signal drops.
/// 2. Otherwise, online, the web map's own basemap.
/// 3. Otherwise there is no basemap here: the layers still draw over a plain background and the screen says so.
///
/// `packages` must only list packages whose file is on disk.
func chooseBasemap(online: Bool, packages: [PackageExtent], center: LatLon?, onlineBasemap: OnlineBasemap?,
                   picked: OnlineBasemap? = nil, offlinePickedBasemapId: String? = nil) -> BasemapChoice {
    if online, let picked, picked.usable { return .online(picked) }
    if let center {
        let here = packages.filter { $0.contains(center) }
        // An imagery package the person picked, then the streets package, then any other.
        if let id = offlinePickedBasemapId, let pkg = here.first(where: { $0.basemapId == id }) { return .offline(pkg) }
        if let pkg = here.first(where: { !$0.isRaster }) ?? here.first { return .offline(pkg) }
    }
    if online, let onlineBasemap, onlineBasemap.usable { return .online(onlineBasemap) }
    return .noBasemapHere
}

/// What the Basemaps tab offers while offline: the offline maps that cover the view centre, streets first, then
/// imagery by name. Mirrors Android's `offlineBasemapsAt`.
func offlineBasemapsAt(_ packages: [PackageExtent], center: LatLon?) -> [PackageExtent] {
    guard let center else { return [] }
    return packages.filter { $0.contains(center) }.sorted {
        if $0.isRaster != $1.isRaster { return !$0.isRaster }
        return ($0.basemapName ?? $0.areaName).lowercased() < ($1.basemapName ?? $1.areaName).lowercased()
    }
}

/// Everything the map needs to draw one downloaded collection.
struct MapContent: Equatable {
    var collectionId: String
    var title: String
    /// Top of the render stack first.
    var layers: [MapLayerSpec]
    /// GeoJSON `FeatureCollection` text per `MapLayerSpec.id`.
    var geoJson: [String: String]
    /// Prepared packages whose file is on disk.
    var packages: [PackageExtent]
    var onlineBasemap: OnlineBasemap?
    var onlineBasemapId: String?
    var mapId: String?
    var basemapOptions: [BasemapOption] = []
    /// `[west, south, east, north]` around the cached features, or around the packages.
    var bounds: [Double]?
    /// A collection that is not on the device draws from the portal's vector tiles: the tile URL template per
    /// `MapLayerSpec.id`. Empty for a downloaded collection. `geoJson` then holds only what this phone queued.
    var vectorTiles: [String: String] = [:]
    /// Where the portal serves map fonts (`{fontstack}` and `{range}` left for MapLibre), so layer labels can draw.
    /// Nil when the portal is not known; labels are then left off.
    var glyphsUrl: String?

    /// A copy of the collection is on this device (a downloaded collection can still be shown live).
    var downloaded = false

    var onlineOnly: Bool { !vectorTiles.isEmpty }
}
