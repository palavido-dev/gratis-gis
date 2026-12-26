// SPDX-License-Identifier: AGPL-3.0-or-later
import AVFoundation
import UIKit

/// What a stored video says about itself: its length (written into the answer as `durationSec`, as Android and the web do)
/// and its first frame (for the tile). The stored file has no extension, so it is read through a link named `.mp4`.
enum VideoFacts {
    /// Whole seconds, rounded to the nearest, at least 1 for any clip with content; nil when unknown (Android `VideoAnswer.seconds`).
    static func wholeSeconds(_ seconds: Double?) -> Int? {
        guard let seconds, seconds.isFinite, seconds > 0 else { return nil }
        return max(1, Int(seconds + 0.5))
    }

    /// The first frame and the length in seconds of the clip at `source`.
    static func load(_ source: URL, wantFrame: Bool = true) async -> (frame: UIImage?, seconds: Double?) {
        guard let link = Self.mp4Link(to: source) else { return (nil, nil) }
        defer { try? FileManager.default.removeItem(at: link) }
        let asset = AVURLAsset(url: link)
        var seconds: Double?
        if let duration = try? await asset.load(.duration) {
            let s = CMTimeGetSeconds(duration)
            if s.isFinite, s > 0 { seconds = s }
        }
        var frame: UIImage?
        if wantFrame {
            let generator = AVAssetImageGenerator(asset: asset)
            generator.appliesPreferredTrackTransform = true
            generator.maximumSize = CGSize(width: 240, height: 240)
            if let image = try? await generator.image(at: .zero).image { frame = UIImage(cgImage: image) }
        }
        return (frame, seconds)
    }

    /// `durationSec` for a video's descriptor, or nil for anything else or a clip that cannot be read.
    static func durationSec(mimeType: String, file: URL?) async -> Int? {
        guard mimeType.hasPrefix("video/"), let file else { return nil }
        return wholeSeconds(await load(file, wantFrame: false).seconds)
    }

    private static func mp4Link(to source: URL) -> URL? {
        let link = FileManager.default.temporaryDirectory.appendingPathComponent("facts-\(UUID().uuidString).mp4")
        if (try? FileManager.default.linkItem(at: source, to: link)) != nil { return link }
        if (try? FileManager.default.copyItem(at: source, to: link)) != nil { return link }
        return nil
    }
}
