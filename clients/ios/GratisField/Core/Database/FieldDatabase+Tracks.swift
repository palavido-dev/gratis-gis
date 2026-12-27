// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import GRDB

/// The track log's rows (Android `TrackDao`).
extension FieldDatabase {
    func insertTrack(_ row: TrackRecord) async throws { try await queue.write { db in try row.insert(db) } }

    func insertTrackPoint(_ row: TrackPointRecord) async throws {
        try await queue.write { db in
            var r = row
            try r.insert(db)
        }
    }

    func updateTrackProgress(id: String, pointCount: Int, distanceM: Double) async throws {
        try await queue.write { db in
            try db.execute(sql: "UPDATE track SET pointCount = ?, distanceM = ? WHERE id = ?", arguments: [pointCount, distanceM, id])
        }
    }

    func finishTrack(id: String, endedAt: String, pointCount: Int, distanceM: Double) async throws {
        try await queue.write { db in
            try db.execute(sql: "UPDATE track SET endedAt = ?, pointCount = ?, distanceM = ? WHERE id = ?",
                           arguments: [endedAt, pointCount, distanceM, id])
        }
    }

    func track(id: String) async throws -> TrackRecord? {
        try await queue.read { db in try TrackRecord.fetchOne(db, key: id) }
    }

    /// One person's tracks on one portal, newest first. A track with no recorded owner belongs to nobody here, so it is
    /// listed for no one.
    func tracks(userId: String, portal: String) async throws -> [TrackRecord] {
        try await queue.read { db in
            try TrackRecord.filter(Column("ownerUserId") == userId && Column("portal") == portal)
                .order(Column("startedAt").desc).fetchAll(db)
        }
    }

    /// How many tracks have no recorded owner (made before tracks were stamped). They are kept, and listed for no one.
    func unownedTrackCount() async throws -> Int {
        try await queue.read { db in
            try Int.fetchOne(db, sql: "SELECT COUNT(*) FROM track WHERE ownerUserId IS NULL OR portal IS NULL") ?? 0
        }
    }

    /// Delete one person's tracks on one portal and their points. Used only when an organization clears a removed account.
    func deleteTracks(userId: String, portal: String) async throws {
        try await queue.write { db in
            try db.execute(sql: "DELETE FROM track_point WHERE trackId IN (SELECT id FROM track WHERE ownerUserId = ? AND portal = ?)",
                           arguments: [userId, portal])
            try db.execute(sql: "DELETE FROM track WHERE ownerUserId = ? AND portal = ?", arguments: [userId, portal])
        }
    }

    /// The newest track with no end: one the process died in the middle of.
    func unfinishedTrack(except activeId: String? = nil) async throws -> TrackRecord? {
        try await queue.read { db in
            try TrackRecord.filter(Column("endedAt") == nil && Column("id") != (activeId ?? "")).order(Column("startedAt").desc).fetchOne(db)
        }
    }

    func trackPoints(trackId: String) async throws -> [TrackPointRecord] {
        try await queue.read { db in
            try TrackPointRecord.filter(Column("trackId") == trackId).order(Column("fixAtMs"), Column("id")).fetchAll(db)
        }
    }

    /// The track and its points (foreign keys are off, so the points are removed by hand).
    func deleteTrack(id: String) async throws {
        try await queue.write { db in
            try db.execute(sql: "DELETE FROM track_point WHERE trackId = ?", arguments: [id])
            try db.execute(sql: "DELETE FROM track WHERE id = ?", arguments: [id])
        }
    }

    /// A track still open when the process died (a kill, a crash, a flat battery) is closed at its last point so it
    /// lists as a finished walk. `except` is the track being recorded now, which is open on purpose.
    func closeInterruptedTrack(except activeId: String? = nil) async throws {
        while let open = try await unfinishedTrack(except: activeId) {
            let last = try await trackPoints(trackId: open.id).last
            let endMs = last?.fixAtMs ?? (GpxWriter.parseInstant(open.startedAt) ?? 0)
            try await finishTrack(id: open.id, endedAt: TrackSession.iso(endMs), pointCount: open.pointCount, distanceM: open.distanceM)
        }
    }
}

/// Tracks in the device database. `ownerUserId` and `portal` stamp each new track with who recorded it.
struct DatabaseTrackStore: TrackStore {
    let database: FieldDatabase
    let ownerUserId: String?
    let portal: String?

    func begin(id: String, name: String, startedAt: String) async throws {
        try await database.insertTrack(TrackRecord(id: id, name: name, startedAt: startedAt, ownerUserId: ownerUserId, portal: portal))
    }

    func addPoint(trackId: String, point p: TrackPoint) async throws {
        try await database.insertTrackPoint(TrackPointRecord(id: nil, trackId: trackId, lat: p.lat, lon: p.lon, altitudeM: p.altitudeM,
                                                             accuracyM: p.accuracyM, speedMps: p.speedMps, fixAtMs: p.fixAtMs, source: p.source))
    }

    func progress(trackId: String, pointCount: Int, distanceM: Double) async throws {
        try await database.updateTrackProgress(id: trackId, pointCount: pointCount, distanceM: distanceM)
    }

    func finish(trackId: String, endedAt: String, pointCount: Int, distanceM: Double) async throws {
        try await database.finishTrack(id: trackId, endedAt: endedAt, pointCount: pointCount, distanceM: distanceM)
    }
}

enum Tracks {
    /// The track as a GPX file.
    static func gpx(database: FieldDatabase, id: String) async throws -> (name: String, xml: String)? {
        guard let track = try await database.track(id: id) else { return nil }
        let points = try await database.trackPoints(trackId: id).map(\.point)
        return (track.name, GpxWriter.write(name: track.name, points: points))
    }

    /// The file the share sheet hands over: written to the temporary folder, named for the track.
    static func gpxFile(database: FieldDatabase, id: String) async throws -> URL? {
        guard let (name, xml) = try await gpx(database: database, id: id) else { return nil }
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("tracks", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let file = dir.appendingPathComponent(fileName(name))
        try xml.write(to: file, atomically: true, encoding: .utf8)
        return file
    }

    /// Letters, digits and ._- only, as Android names the file.
    static func fileName(_ name: String) -> String {
        var out = ""
        var inRun = false
        for c in name.unicodeScalars {
            if (c.value < 128) && (CharacterSet.alphanumerics.contains(c) || c == "." || c == "_" || c == "-") {
                out.unicodeScalars.append(c)
                inRun = false
            } else if !inRun {
                out += "_"
                inRun = true
            }
        }
        return out + ".gpx"
    }
}
