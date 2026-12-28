// SPDX-License-Identifier: AGPL-3.0-or-later
import AVFoundation
import Foundation

/// A recorded video waiting to be kept. The phone's recorder writes a QuickTime movie, and the portal and the web want
/// an MP4, so each clip is repackaged (the same H.264 video and AAC sound, not encoded again) once it stops. The original
/// stays in this folder until the MP4 is in the store, so a failed repackaging, or the app ending during it, never loses
/// the clip.
enum VideoPending {
    struct RepackageError: Error { var reason: String }

    /// `Application Support/GratisGIS/video-pending`.
    static func folder() throws -> URL {
        let dir = try FieldDatabase.supportDirectory().appendingPathComponent("video-pending", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    /// Recordings this run of the app is working on (being recorded, repackaged or delivered): the launch recovery leaves
    /// them alone, and never works on one twice at the same time.
    private static var busyPaths = Set<String>()
    private static let busyLock = NSLock()

    static func claim(_ url: URL) -> Bool {
        busyLock.lock(); defer { busyLock.unlock() }
        return busyPaths.insert(url.path).inserted
    }

    static func release(_ url: URL) {
        busyLock.lock(); defer { busyLock.unlock() }
        busyPaths.remove(url.path)
    }

    static func isBusy(_ url: URL) -> Bool {
        busyLock.lock(); defer { busyLock.unlock() }
        return busyPaths.contains(url.path)
    }

    /// Where the recorder writes a new clip. It is busy (not the launch recovery's) until it is discarded.
    static func newOriginal() throws -> URL {
        let url = try folder().appendingPathComponent("rec-\(UUID().uuidString).mov")
        _ = claim(url)
        return url
    }

    /// The clip as an MP4 in a new file, the original untouched. Nothing is encoded again.
    static func repackage(_ original: URL) async throws -> URL {
        let asset = AVURLAsset(url: original)
        guard let export = AVAssetExportSession(asset: asset, presetName: AVAssetExportPresetPassthrough) else {
            throw RepackageError(reason: "no export session")
        }
        guard export.supportedFileTypes.contains(.mp4) else { throw RepackageError(reason: "mp4 not supported") }
        let out = FileManager.default.temporaryDirectory.appendingPathComponent("clip-\(UUID().uuidString).mp4")
        export.outputURL = out
        export.outputFileType = .mp4
        export.shouldOptimizeForNetworkUse = true
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in export.exportAsynchronously { done.resume() } }
        guard export.status == .completed, (try? FileManager.default.attributesOfItem(atPath: out.path)[.size] as? NSNumber)?.int64Value ?? 0 > 0 else {
            try? FileManager.default.removeItem(at: out)
            throw RepackageError(reason: export.error?.localizedDescription ?? "export failed")
        }
        return out
    }

    /// What a recording was made for, written beside it when it starts: enough to finish the clip and put it in its form
    /// even if the app ended first.
    struct Sidecar: Codable, Equatable {
        /// The id the clip is kept under, chosen when the recording starts: delivering the same recording again finds the
        /// clip already there and adds nothing.
        var blobId: String
        var questionKey: String
        var path: String
        var entryKeys: [String: String]
        var lineage: String?
        var started: Date
        var maxBytes: Int64?
        var userId: String
        var portal: String
        var collectionId: String
        var dataLayerId: String
        var layerKey: String
        var featureId: String
    }

    static func sidecarURL(for original: URL) -> URL { original.deletingPathExtension().appendingPathExtension("json") }

    static func write(_ note: Sidecar, for original: URL) {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        if let data = try? encoder.encode(note) { try? data.write(to: sidecarURL(for: original), options: .atomic) }
    }

    static func readSidecar(for original: URL) -> Sidecar? {
        guard let data = try? Data(contentsOf: sidecarURL(for: original)) else { return nil }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return try? decoder.decode(Sidecar.self, from: data)
    }

    /// The recording is no longer needed (its clip is kept): it and its note go.
    static func discard(_ original: URL) {
        release(original)
        try? FileManager.default.removeItem(at: original)
        try? FileManager.default.removeItem(at: sidecarURL(for: original))
    }

    /// A second name for the recording in the temporary folder (a hard link, a copy when that is not possible), so the
    /// original survives the clip being moved into the store. Used when the recording cannot be repackaged and is kept as
    /// the QuickTime movie it is.
    static func link(_ original: URL) -> URL? {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("clip-\(UUID().uuidString).mov")
        if (try? FileManager.default.linkItem(at: original, to: url)) != nil { return url }
        if (try? FileManager.default.copyItem(at: original, to: url)) != nil { return url }
        return nil
    }

    /// At launch: the leftovers in the temporary folder that a video makes (a clip's file, the copies made for playing and
    /// reading) go when an hour old. A recording in the pending folder is never touched here, whatever its age.
    static func sweepTemporary(now: Date = Date(), temporary: URL = FileManager.default.temporaryDirectory) {
        let fm = FileManager.default
        for url in (try? fm.contentsOfDirectory(at: temporary, includingPropertiesForKeys: [.contentModificationDateKey])) ?? [] {
            let name = url.lastPathComponent
            guard name.hasSuffix(".mp4") || name.hasSuffix(".mov"), name.hasPrefix("clip-") || name.hasPrefix("play-") || name.hasPrefix("facts-") else { continue }
            let modified = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? now
            // An hour: a clip being kept or played right now is younger.
            if now.timeIntervalSince(modified) >= 3600 { try? fm.removeItem(at: url) }
        }
    }

    /// The recordings of one collection that are not delivered yet, with their sizes: unsent work that removing the
    /// collection would lose, counted in the warning.
    static func recordings(scope: AccountScope, collectionId: String) -> [Int64] {
        guard let dir = try? folder() else { return [] }
        var sizes: [Int64] = []
        for original in ((try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? []) where original.pathExtension == "mov" {
            guard let note = readSidecar(for: original), note.collectionId == collectionId, note.userId == scope.userId, note.portal == scope.portal else { continue }
            sizes.append((try? FileManager.default.attributesOfItem(atPath: original.path)[.size] as? NSNumber)?.int64Value ?? 0)
        }
        return sizes
    }

    /// The work of one collection was filed under a new portal address: the notes of its recordings that are still waiting
    /// (the app ended before the clip was kept) say the new address too, or the launch recovery, which delivers only for the
    /// signed-in person at the note's address, would never deliver them. Safe to repeat.
    static func moveRecordings(userId: String, from: String, to: String, collectionId: String, in pending: URL? = nil) {
        guard let dir = pending ?? (try? folder()) else { return }
        for original in ((try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? []) where original.pathExtension == "mov" {
            guard var note = readSidecar(for: original), note.collectionId == collectionId, note.userId == userId, note.portal == from else { continue }
            note.portal = to
            write(note, for: original)
        }
    }

    /// Account data cleared or a collection taken off the phone: that collection's recordings (unsent work) go with it.
    static func discardRecordings(scope: AccountScope, collectionId: String) {
        guard let dir = try? folder() else { return }
        for original in ((try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? []) where original.pathExtension == "mov" {
            guard !isBusy(original), let note = readSidecar(for: original), note.collectionId == collectionId,
                  note.userId == scope.userId, note.portal == scope.portal else { continue }
            discard(original)
        }
    }

    /// At launch: each recording left in the pending folder is finished and delivered the way a late audio clip is. Only a
    /// recording that cannot be played (cut off while it was written) is deleted, and a note whose recording is gone. A
    /// playable clip is never deleted for its age: it stays until it is delivered. A clip of an account that is not the
    /// one signed in stays for a later launch. A recording that this run is making or working on (it is busy) is not a
    /// leftover and is never touched; one being delivered is not delivered a second time.
    static func recover(store: BlobStore, db: FieldDatabase, environment: PhotoSupport.Environment, in pending: URL? = nil) async {
        let fm = FileManager.default
        guard let dir = pending ?? (try? folder()),
              let files = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else { return }
        for original in files where original.pathExtension == "mov" {
            // No check of the clock: a recording this run makes or works on is held (busy), which is the one guard needed.
            guard claim(original) else { continue }
            defer { release(original) }
            let playable = (try? await AVURLAsset(url: original).load(.isPlayable)) ?? false
            guard playable else { discard(original); continue }
            guard let note = readSidecar(for: original) else { continue }
            let scope = AccountScope(userId: note.userId, portal: note.portal)
            guard await environment.currentScope() == scope else { continue }
            let support = PhotoSupport(store: store, db: db, scope: scope, collectionId: note.collectionId, dataLayerId: note.dataLayerId,
                                       layerKey: note.layerKey, featureId: note.featureId)
            support.environment = environment
            let notAdded = String(localized: "video_not_added")
            // The same recording again (the app ended after the clip was kept but before the recording was cleared): the
            // clip is already in the store under its id, so it is only put in its record (which does nothing when it is there).
            if let kept = try? await db.blob(id: note.blobId) {
                let facts = BlobFacts(fileName: kept.fileName, mimeType: kept.mimeType, sizeBytes: kept.sizeBytes)
                _ = await support.addLateClip(kept.id, facts: facts, path: note.path, entryKeys: note.entryKeys, lineage: note.lineage, notAdded: notAdded)
                discard(original)
                continue
            }
            let suffix = String(UUID().uuidString.prefix(4)).lowercased()
            var file = original, name = "", mime = ""
            if let mp4 = try? await repackage(original) {
                file = mp4
                name = VideoLimits.fileName(at: note.started, suffix: suffix)
                mime = "video/mp4"
            } else if let link = link(original) {
                file = link
                name = VideoLimits.fileName(at: note.started, suffix: suffix, ext: "mov")
                mime = "video/quicktime"
            } else { continue }
            do {
                // A clip that takes the question over its limit is added all the same: nothing older is deleted, and the
                // form shows the over-limit state so the person chooses which to keep.
                let added = try await support.addFile(questionKey: note.questionKey, movingFile: file, fileName: name, mimeType: mime,
                                                      limit: note.maxBytes, id: note.blobId)
                _ = await support.addLateClip(added.record.id, facts: added.facts, path: note.path, entryKeys: note.entryKeys, lineage: note.lineage, notAdded: notAdded)
                discard(original)
            } catch is FileTooLargeError {
                discard(original)
            } catch {
                continue
            }
        }
        for json in files where json.pathExtension == "json" {
            if !fm.fileExists(atPath: json.deletingPathExtension().appendingPathExtension("mov").path) { try? fm.removeItem(at: json) }
        }
    }
}
