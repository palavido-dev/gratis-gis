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

    /// Launch clean-up: files in the pending folder older than `keepFor` (a day) go, and so do the leftovers in the temporary
    /// folder that a video leaves (a clip's MP4, the copies made for playing and reading). A recording younger than that
    /// may be one that still waits to be repackaged, and is never touched.
    static func sweep(now: Date = Date(), keepFor: TimeInterval = 24 * 3600, pending: URL? = nil, temporary: URL = FileManager.default.temporaryDirectory) {
        let fm = FileManager.default
        if let dir = pending ?? (try? folder()) {
            for url in (try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey])) ?? [] {
                let modified = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? now
                if now.timeIntervalSince(modified) >= keepFor { try? fm.removeItem(at: url) }
            }
        }
        for url in (try? fm.contentsOfDirectory(at: temporary, includingPropertiesForKeys: [.contentModificationDateKey])) ?? [] {
            let name = url.lastPathComponent
            guard name.hasSuffix(".mp4"), name.hasPrefix("clip-") || name.hasPrefix("play-") || name.hasPrefix("facts-") else { continue }
            let modified = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? now
            // An hour: a clip being kept or played right now is younger.
            if now.timeIntervalSince(modified) >= 3600 { try? fm.removeItem(at: url) }
        }
    }
}
