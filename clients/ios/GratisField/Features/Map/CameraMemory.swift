// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Where the person last had each collection's map: centre, zoom and bearing, kept per collection so opening it again
/// shows that place, and the first time (nothing kept) the extent of its data. One dictionary under one key, so
/// signing out clears it with one call.
enum CameraMemory {
    static let key = "map.camera"

    struct View: Equatable, Codable {
        var lat: Double
        var lon: Double
        var zoom: Double
        var bearing: Double
    }

    private static func all(_ defaults: UserDefaults) -> [String: View] {
        guard let data = defaults.data(forKey: key) else { return [:] }
        return (try? JSONDecoder().decode([String: View].self, from: data)) ?? [:]
    }

    static func saved(_ collectionId: String, defaults: UserDefaults = .standard) -> View? {
        guard let v = all(defaults)[collectionId], v.lat.isFinite, v.lon.isFinite, v.zoom.isFinite, abs(v.lat) <= 90, abs(v.lon) <= 180 else { return nil }
        return v
    }

    static func save(_ collectionId: String, _ view: View, defaults: UserDefaults = .standard) {
        var everything = all(defaults)
        everything[collectionId] = view
        defaults.set(try? JSONEncoder().encode(everything), forKey: key)
    }

    static func clearAll(defaults: UserDefaults = .standard) { defaults.removeObject(forKey: key) }

    /// The widest view worth remembering: a map left at whole-world zoom (never framed, or pinched out) is not a place.
    static let minimumUsefulZoom = 2.0
}
