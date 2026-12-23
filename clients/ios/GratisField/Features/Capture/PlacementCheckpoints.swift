// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// A line or polygon that was being placed: which layer, and the vertices so far (Android `PlacementCheckpoint`).
/// Streamed or hand placed makes no difference once saved: a resumed shape keeps every vertex.
struct PlacementCheckpoint: Codable, Equatable {
    var templateId: String
    var vertices: [LatLon]
    /// Whether streaming was in use, so a resumed shape comes back paused and ready to carry on.
    var streamed: Bool
    /// The collection the layer belongs to, so the shape can be offered, and opened, from any collection.
    var collectionId: String?
    /// That collection's title as it was, for the offer's wording when it is not the one on screen.
    var collectionName: String?
}

/// Where an unfinished shape is kept while it is drawn, so a killed app does not lose it. There is one: only one shape
/// is ever being placed.
protocol PlacementCheckpoints {
    /// Keep `checkpoint`, or forget the saved one when nil.
    func save(_ checkpoint: PlacementCheckpoint?) async
    /// The saved shape, if it belongs to the signed-in account.
    func load() async -> PlacementCheckpoint?
}

struct NoPlacementCheckpoints: PlacementCheckpoints {
    func save(_ checkpoint: PlacementCheckpoint?) async {}
    func load() async -> PlacementCheckpoint? { nil }
}

/// `PlacementCheckpoints` in one small file. `owner` names the signed-in account (nil when nobody is): another
/// account's shape is never offered, and nothing is saved while nobody is signed in.
struct FilePlacementCheckpoints: PlacementCheckpoints {
    let url: URL
    let owner: () async -> String?

    private struct Stored: Codable {
        var owner: String
        var checkpoint: PlacementCheckpoint
    }

    func save(_ checkpoint: PlacementCheckpoint?) async {
        guard let checkpoint else {
            try? FileManager.default.removeItem(at: url)
            return
        }
        guard let who = await owner(), let data = try? JSONEncoder().encode(Stored(owner: who, checkpoint: checkpoint)) else { return }
        // Written beside the file and moved over it, so a kill mid-write leaves the last good one.
        try? data.write(to: url, options: .atomic)
    }

    func load() async -> PlacementCheckpoint? {
        guard let who = await owner(), let data = try? Data(contentsOf: url),
              let stored = try? JSONDecoder().decode(Stored.self, from: data), stored.owner == who else { return nil }
        return stored.checkpoint
    }
}
