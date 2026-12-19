// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Where one offline area stands on this device. Mirrors Android's `AreaState`.
enum AreaState: Equatable {
    /// On the device and the same build the portal serves.
    case ready
    /// On the device, and the portal has a newer build.
    case updateAvailable
    /// The portal has a ready package; the device has none.
    case notDownloaded
    /// The portal is still building the package.
    case preparing
    /// The portal could not build the package.
    case failed
    /// On the device, but the portal no longer lists the area.
    case onDeviceOnly
}

/// One card of the offline areas list.
struct AreaRow: Equatable, Identifiable {
    var areaId: String
    var name: String
    var state: AreaState
    /// What the file takes on the device, or what the portal says the download is.
    var sizeBytes: Int64?
    var minZoom: Int?
    var maxZoom: Int?
    /// ISO time the device's copy was downloaded; nil when it has none.
    var downloadedAt: String?
    /// The portal's reason, when the build failed.
    var failure: String?
    /// While the portal prepares the area: percent done, or nil when it cannot say yet.
    var prepPercent: Int?

    var id: String { areaId }
    var onDevice: Bool { state == .ready || state == .updateAvailable || state == .onDeviceOnly }
    var canDownload: Bool { state == .notDownloaded }
    var canUpdate: Bool { state == .updateAvailable }
    var canDelete: Bool { onDevice }
    /// Only an area the person chose on their own phone (`u-...`, not an imagery row) can be renamed.
    var canRename: Bool { areaId.hasPrefix("u-") && !areaId.contains("@@") }
}

enum OfflineAreasModel {
    /// The cards, by area name. `server` is the portal's list, or nil when the portal could not be asked
    /// (offline, signed out): then the device's own packages are listed as they are, with no claim about
    /// whether a newer build exists. `stored` is what the database holds for the collection; a row whose
    /// file is gone counts as not on the device.
    static func rows(server: [OfflineAreaWithPackage]?, stored: [OfflinePackageRecord],
                     fileExists: (OfflinePackageRecord) -> Bool) -> [AreaRow] {
        var local: [String: OfflinePackageRecord] = [:]
        for pkg in stored where fileExists(pkg) { local[pkg.areaId] = pkg }
        guard let server else {
            return local.values.map { onDevice($0, state: .ready, entry: nil) }.sorted(by: byName)
        }
        var out: [AreaRow] = []
        for entry in server {
            let ready: OfflinePackageSummary? = entry.current.flatMap { $0.status == "ready" ? $0 : nil }
            if let pkg = local[entry.area.id] {
                let newer: Bool = ready.map { $0.id != pkg.packageId } ?? false
                out.append(onDevice(pkg, state: newer ? .updateAvailable : .ready, entry: entry))
            } else if let ready {
                out.append(AreaRow(areaId: entry.area.id, name: entry.area.name, state: .notDownloaded, sizeBytes: ready.sizeBytes,
                                   minZoom: entry.area.minZoom, maxZoom: entry.area.maxZoom, downloadedAt: nil, failure: nil))
            } else if entry.pending == nil, let failed = entry.lastFailure {
                // Nothing usable on the portal: the last build failed.
                out.append(AreaRow(areaId: entry.area.id, name: entry.area.name, state: .failed, sizeBytes: nil,
                                   minZoom: entry.area.minZoom, maxZoom: entry.area.maxZoom, downloadedAt: nil, failure: failed.error))
            } else {
                out.append(AreaRow(areaId: entry.area.id, name: entry.area.name, state: .preparing, sizeBytes: nil,
                                   minZoom: entry.area.minZoom, maxZoom: entry.area.maxZoom, downloadedAt: nil, failure: nil,
                                   prepPercent: PersonalAreaBuild.progress([entry], elapsed: 0)?.percent))
            }
        }
        let listed = Set(server.map { $0.area.id })
        for pkg in local.values where !listed.contains(pkg.areaId) {
            out.append(onDevice(pkg, state: .onDeviceOnly, entry: nil))
        }
        return out.sorted(by: byName)
    }

    private static func byName(_ a: AreaRow, _ b: AreaRow) -> Bool {
        a.name.lowercased() < b.name.lowercased()
    }

    private static func onDevice(_ pkg: OfflinePackageRecord, state: AreaState, entry: OfflineAreaWithPackage?) -> AreaRow {
        AreaRow(areaId: pkg.areaId, name: entry?.area.name ?? pkg.areaName, state: state, sizeBytes: pkg.sizeBytes,
                minZoom: entry?.area.minZoom, maxZoom: entry?.area.maxZoom, downloadedAt: pkg.downloadedAt, failure: nil)
    }

    /// The share of a package download that has arrived, 0 to 100, or nil when the size is unknown.
    static func percent(received: Int64, total: Int64?) -> Int? {
        guard let total, total > 0 else { return nil }
        let clamped = min(max(received, 0), total)
        return Int(clamped * 100 / total)
    }
}
