// SPDX-License-Identifier: AGPL-3.0-or-later
import CryptoKit
import MapLibre
import UIKit

/// The small picture on a basemap's card, over where the map is looking: one raster tile for a tile-template
/// basemap, or a small MapLibre render for a vector style. Either is kept on disk, so it still shows with no
/// signal; one never fetched gets a plain placeholder. Mirrors Android's `BasemapPreviews`.
final class BasemapPreviews {
    /// Far enough in to read as a map (roads, water, land use), near enough that every basemap has the tile.
    static let zoom = 9
    private static let snapSize = CGSize(width: 320, height: 176)
    private static let snapshotTimeout: TimeInterval = 20

    private let dir: URL
    private let session: URLSession
    /// One snapshot at a time: each render builds its own GL context, and a sheet of cards would start them all at once.
    private let snapshotLock = CollectionLocks()

    init(dir: URL? = nil, session: URLSession? = nil) {
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory
        self.dir = dir ?? caches.appendingPathComponent("basemap-previews", isDirectory: true)
        if let session {
            self.session = session
        } else {
            let config = URLSessionConfiguration.default
            config.timeoutIntervalForRequest = 10
            self.session = URLSession(configuration: config)
        }
    }

    /// The picture for `basemap` over (`lat`, `lon`), or nil when it cannot be had and was never kept.
    func load(_ basemap: OnlineBasemap, lat: Double, lon: Double) async -> UIImage? {
        if (basemap.tileUrl ?? "").isEmpty, let style = basemap.styleUrl, !style.isEmpty {
            return await renderStyle(style, lat: lat, lon: lon)
        }
        return await loadTile(basemap, lat: lat, lon: lon)
    }

    private func loadTile(_ basemap: OnlineBasemap, lat: Double, lon: Double) async -> UIImage? {
        guard let template = basemap.tileUrl, let urlText = Self.tileURL(template, lat: lat, lon: lon, zoom: Self.zoom),
              let url = URL(string: urlText) else { return nil }
        let file = dir.appendingPathComponent(Self.digest(template) + ".tile")
        // A kept picture is not tied to the place: any tile says what the basemap looks like.
        if let data = try? Data(contentsOf: file), let image = UIImage(data: data) { return image }
        var request = URLRequest(url: url)
        request.setValue("GratisGIS-Field", forHTTPHeaderField: "User-Agent")
        guard let (data, response) = try? await session.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200, let image = UIImage(data: data) else { return nil }
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try? data.write(to: file)
        return image
    }

    private func renderStyle(_ styleUrl: String, lat: Double, lon: Double) async -> UIImage? {
        let file = dir.appendingPathComponent(Self.digest(styleUrl) + ".png")
        if let data = try? Data(contentsOf: file), let image = UIImage(data: data) { return image }
        guard let url = URL(string: styleUrl) else { return nil }
        let image: UIImage? = try? await snapshotLock.withLock("snapshot") { await self.snapshot(url, lat: lat, lon: lon) }
        guard let image else { return nil }
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try? image.pngData()?.write(to: file)
        return image
    }

    /// MapLibre's snapshotter calls back once the style and its tiles have drawn; give up after 20 seconds.
    @MainActor
    private func snapshot(_ styleUrl: URL, lat: Double, lon: Double) async -> UIImage? {
        let camera = MLNMapCamera(lookingAtCenter: CLLocationCoordinate2D(latitude: lat, longitude: lon),
                                  altitude: 0, pitch: 0, heading: 0)
        let options = MLNMapSnapshotOptions(styleURL: styleUrl, camera: camera, size: Self.snapSize)
        options.zoomLevel = Double(Self.zoom)
        let snapshotter = MLNMapSnapshotter(options: options)
        return await withCheckedContinuation { (cont: CheckedContinuation<UIImage?, Never>) in
            var done = false
            let finish: (UIImage?) -> Void = { image in
                if done { return }
                done = true
                snapshotter.cancel()
                cont.resume(returning: image)
            }
            snapshotter.start { snapshot, _ in finish(snapshot?.image) }
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.snapshotTimeout) { finish(nil) }
        }
    }

    /// The tile URL for `template` (`{z}/{x}/{y}`, with `{s}`, `{-y}` and `{r}` tolerated) over a place, or nil
    /// for no template or one that is not a raster tile URL.
    static func tileURL(_ template: String?, lat: Double, lon: Double, zoom: Int) -> String? {
        guard let template, !template.isEmpty, template.contains("{z}"), template.contains("{x}") else { return nil }
        let n = pow(2.0, Double(zoom))
        let last = Int(n) - 1
        let x = min(max(Int((lon + 180.0) / 360.0 * n), 0), last)
        let latRad = min(max(lat, -85.0), 85.0) * Double.pi / 180.0
        let yRaw = (1.0 - log(tan(latRad) + 1.0 / cos(latRad)) / Double.pi) / 2.0 * n
        let y = min(max(Int(yRaw), 0), last)
        return template
            .replacingOccurrences(of: "{z}", with: String(zoom))
            .replacingOccurrences(of: "{x}", with: String(x))
            .replacingOccurrences(of: "{y}", with: String(y))
            .replacingOccurrences(of: "{-y}", with: String(last - y))
            .replacingOccurrences(of: "{s}", with: "a")
            .replacingOccurrences(of: "{r}", with: "")
    }

    static func digest(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined().prefix(24).description
    }
}
