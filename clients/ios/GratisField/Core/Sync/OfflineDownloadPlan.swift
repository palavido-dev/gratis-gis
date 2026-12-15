// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// How much map detail to save. The person never sees zoom numbers.
enum DetailChoice: Equatable {
    case standard, closeUp
    var maxZoom: Int { self == .standard ? 14 : 15 }
}

/// Imagery detail for a detail choice. The street map stops at zoom 15 (14 standard, 15 close up) and the phone
/// enlarges it beyond that, but imagery has real detail deeper down, so close up asks for much more of it.
/// Keep in step with Android's `OfflineImageryDetail`.
enum OfflineImageryDetail {
    static func forStreets(_ maxZoom: Int) -> Int { maxZoom >= 15 ? 18 : 16 }
}

/// What to change when the box is too big.
enum OverLimitReason: Equatable { case streets, imagery, closeUp }

/// What the person has chosen on the one-step download sheet, before pressing Download. Mirrors Android's
/// `OfflineDownloadPlan`.
struct OfflineDownloadPlan: Equatable {
    var detail: DetailChoice = .standard
    /// Imagery basemaps ticked. Streets are always included.
    var imageryIds: Set<String> = []
    /// The portal's estimate for the box at this detail: streets first, then each imagery basemap.
    var options: [OfflineEstimateOption] = []
    /// Records the download will bring, or nil when not known yet.
    var recordCount: Int?

    static let largeBytes: Int64 = 250 * 1024 * 1024

    /// The imagery the person may tick: the portal's own verdict, nothing else.
    var imagery: [OfflineEstimateOption] { options.filter { $0.basemapId != nil } }

    private var streets: OfflineEstimateOption? { options.first { $0.basemapId == nil } }

    /// The options that will be built: streets plus each ticked imagery map that is allowed.
    var chosen: [OfflineEstimateOption] {
        (streets.map { [$0] } ?? []) + imagery.filter { o in o.basemapId.map(imageryIds.contains) == true && o.allowed }
    }

    var estimatedBytes: Int64 { chosen.reduce(0) { $0 + $1.estimatedBytes } }

    /// True when a chosen map is over the portal's limit for this box, so Download stays off.
    var overLimit: Bool { chosen.contains { $0.overLimit } }

    /// Ticking a map the portal disallows does nothing, so Download can never ask for it.
    func toggled(_ basemapId: String) -> OfflineDownloadPlan {
        guard let option = imagery.first(where: { $0.basemapId == basemapId }), option.allowed else { return self }
        var next = self
        if next.imageryIds.contains(basemapId) { next.imageryIds.remove(basemapId) } else { next.imageryIds.insert(basemapId) }
        return next
    }

    /// The ids to send with the request: only allowed maps that are ticked.
    var requestedBasemapIds: [String] { chosen.compactMap { $0.basemapId } }

    /// Names of the chosen maps for the total line, as the portal named them.
    var chosenNames: [String] { chosen.map { $0.name } }

    /// Why Download is off because the box is too big, so the screen can say what to change in the person's language.
    var overLimitReason: OverLimitReason? {
        guard overLimit else { return nil }
        if detail == .closeUp { return .closeUp }
        if chosen.contains(where: { $0.overLimit && $0.basemapId != nil }) { return .imagery }
        return .streets
    }

    /// True when the phone should warn about a big download before it starts.
    var largeDownload: Bool { estimatedBytes >= Self.largeBytes }
}

/// How much of the chosen box the portal's streets file has tiles for. Mirrors Android's `StreetsCoverage`.
enum StreetsCoverage: Equatable {
    /// All of it, or the portal did not say (no warning).
    case full
    /// Some of it: the rest will be blank.
    case partly
    /// None of it: the map would be blank.
    case outside

    /// `box` and `coverage` are west, south, east, north in degrees. A nil coverage means no limit is known.
    static func of(_ box: [Double], _ coverage: [Double]?) -> StreetsCoverage {
        guard let coverage, coverage.count == 4, box.count == 4 else { return .full }
        let overlaps = box[0] < coverage[2] && box[2] > coverage[0] && box[1] < coverage[3] && box[3] > coverage[1]
        if !overlaps { return .outside }
        let inside = box[0] >= coverage[0] && box[2] <= coverage[2] && box[1] >= coverage[1] && box[3] <= coverage[3]
        return inside ? .full : .partly
    }
}
