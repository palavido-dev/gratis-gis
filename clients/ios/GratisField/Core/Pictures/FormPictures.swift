// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import ImageIO
import UIKit

/// The pictures of image questions as images: the bytes come from `PictureCache` (kept on the phone, per account), and
/// are read at the size the screen needs, so a huge picture cannot fill memory. A few decoded pictures are kept in memory
/// so scrolling a form does not decode them again; that copy is dropped on sign-out. Same rules as Android's `FormPictures`.
final class FormPictures: @unchecked Sendable {
    /// The one the app uses. `AppModel` points it at the signed-in portal.
    static let shared = FormPictures()

    /// More pixels than this is refused before it is decoded (a decompression bomb).
    static let maxPixels = 40_000_000
    static let displayEdge = 1600
    static let tileEdge = 600

    private let lock = NSLock()
    private var cache: PictureCache
    private let memory = NSCache<NSString, UIImage>()

    private init() {
        cache = FormPictures.makeCache(account: { nil }, apiBase: { nil }, signedIn: { _, _ in nil })
        memory.totalCostLimit = 24 * 1024 * 1024
    }

    /// For tests and for `attach`: a cache with its own folder and fetchers.
    init(cache: PictureCache) {
        self.cache = cache
        memory.totalCostLimit = 24 * 1024 * 1024
    }

    static func makeCache(account: @escaping @Sendable () async -> String?, apiBase: @escaping @Sendable () async -> String?,
                          signedIn: @escaping @Sendable (String, Int) async -> Data?, root: URL? = nil) -> PictureCache {
        let fetcher = PictureFetcher()
        let folder = root ?? (FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory)
            .appendingPathComponent("form-pictures", isDirectory: true)
        return PictureCache(root: folder, account: account, apiBaseUrl: apiBase, signedIn: signedIn,
                            plain: { url, max in await fetcher.fetch(url, maxBytes: max) })
    }

    /// Points the pictures at the signed-in portal and account.
    func attach(client: PortalClient?, scope: @escaping @Sendable () async -> AccountScope?) {
        let next = FormPictures.makeCache(
            account: { await scope().map { PictureAccount.key(userId: $0.userId, portal: $0.portal) } },
            apiBase: { client?.apiBaseUrl },
            signedIn: { url, max in try? await client?.bytes(of: url, maxBytes: max) })
        lock.lock(); cache = next; lock.unlock()
        memory.removeAllObjects()
    }

    /// What a download and a removal call to keep a collection's pictures and let them go. It follows the signed-in account.
    var keeper: PictureKeeper { current() }

    private func current() -> PictureCache { lock.lock(); defer { lock.unlock() }; return cache }

    /// The picture at `address`, no larger than `maxEdge` pixels on its long side, or nil when there is none to show.
    func image(_ address: String?, maxEdge: Int) async -> UIImage? {
        let cache = current()
        guard let acct = await cache.currentAccount() else { return nil }
        // A data: picture can be megabytes of text, so a long address is keyed by its hash.
        let shown = (address ?? "").count > 512 ? PictureCache.hash(address ?? "") : (address ?? "")
        let key = "\(acct)|\(maxEdge)|\(shown)" as NSString
        if let hit = memory.object(forKey: key) { return hit }
        guard let bytes = await cache.bytes(for: address), let image = Self.decode(bytes, maxEdge: maxEdge) else { return nil }
        memory.setObject(image, forKey: key, cost: Int(image.size.width * image.size.height * image.scale * image.scale * 4))
        return image
    }

    func clearAll() {
        current().clearAll()
        memory.removeAllObjects()
    }

    /// `bytes` as an image no larger than needed for `maxEdge`, or nil when they are not a picture this phone can read.
    static func decode(_ bytes: Data, maxEdge: Int) -> UIImage? {
        guard let source = CGImageSourceCreateWithData(bytes as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              CGImageSourceGetCount(source) > 0,
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let w = props[kCGImagePropertyPixelWidth] as? Int, let h = props[kCGImagePropertyPixelHeight] as? Int,
              w > 0, h > 0, w * h <= maxPixels else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxEdge,
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: cg)
    }
}
