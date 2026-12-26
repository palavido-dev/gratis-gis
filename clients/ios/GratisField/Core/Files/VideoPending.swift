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

    /// Where the recorder writes a new clip.
    static func newOriginal() throws -> URL { try folder().appendingPathComponent("rec-\(UUID().uuidString).mov") }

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

    /// At launch: each recording left in the pending folder is finished and delivered the way a late audio clip is. Only a
    /// recording that cannot be played (cut off while it was written) is deleted, and a note whose recording is gone. A
    /// playable clip is never deleted for its age: it stays until it is delivered. A clip of an account that is not the
    /// one signed in stays for a later launch.
    static func recover(store: BlobStore, db: FieldDatabase, environment: PhotoSupport.Environment, in pending: URL? = nil) async {
        let fm = FileManager.default
        guard let dir = pending ?? (try? folder()), let files = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else { return }
        for original in files where original.pathExtension == "mov" {
            let playable = (try? await AVURLAsset(url: original).load(.isPlayable)) ?? false
            guard playable else { discard(original); continue }
            guard let note = readSidecar(for: original) else { continue }
            let scope = AccountScope(userId: note.userId, portal: note.portal)
            guard await environment.currentScope() == scope else { continue }
            let support = PhotoSupport(store: store, db: db, scope: scope, collectionId: note.collectionId, dataLayerId: note.dataLayerId,
                                       layerKey: note.layerKey, featureId: note.featureId)
            support.environment = environment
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
                let added = try await support.addFile(questionKey: note.questionKey, movingFile: file, fileName: name, mimeType: mime, limit: note.maxBytes)
                _ = await support.addLateClip(added.record.id, facts: added.facts, path: note.path, entryKeys: note.entryKeys, lineage: note.lineage)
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
