// SPDX-License-Identifier: AGPL-3.0-or-later
import CryptoKit
import Foundation
import UIKit

/// Where a picture's bytes are: a file on this phone (a photo taken here and not sent yet), or an address on the portal.
enum PhotoSource: Equatable {
    case local(URL)
    case remote(String)
}

/// One picture of a feature, for the strip on the details sheet and the larger view.
struct FeaturePhoto: Identifiable, Equatable {
    let id: String
    let name: String
    let source: PhotoSource
    /// A layer attachment (on the portal or still on this phone): the person may delete it here. A form photo answer is
    /// edited out of the record instead.
    var deletable = false
    /// The file's type as the portal knows it, kept for a queued delete.
    var mime = ""
}

/// A photo answer as the portal stores it in the record: `{name, mimeType, sizeBytes, url, key}`.
struct PhotoDescriptor: Equatable {
    var name: String
    var url: String
    var mimeType: String
    var key: String
}

/// One row of `GET .../features/{globalId}/attachments`.
struct AttachmentSummary: Decodable, Equatable {
    var id: String
    var fileName: String
    var mime: String?
    var sizeBytes: Int64?
    /// The API's own address for the object; fetching it needs the sign-in token.
    var storageUrl: String?
}

/// What the sheet needs to find a feature's pictures, taken from the record when it was read.
struct PhotoContext: Equatable {
    var collectionId: String
    var dataLayerId: String
    var layerKey: String
    var globalId: String
    /// The layer's attachments switch: layer attachments are listed and shown only while it is on.
    var attachmentsEnabled: Bool
    var properties: JSONObject
    /// The record is on the portal (not a record still waiting in the outbox with no server copy).
    var onPortal: Bool
}

/// Finding a feature's pictures (Android `FeaturePhotos`). Form photo questions leave descriptors in the record's
/// properties; a layer's attachments are rows on the portal; a photo taken on this phone and not yet sent is a file
/// named by a blob row.
enum FeaturePhotos {
    /// The picture descriptors anywhere in `properties`: objects that carry a `url` and an image type, in lists at the
    /// top or nested inside repeat answers.
    static func descriptors(_ properties: JSONObject) -> [PhotoDescriptor] {
        var out: [PhotoDescriptor] = []
        func walk(_ value: JSONValue, _ depth: Int) {
            if depth > 6 { return }
            switch value {
            case .array(let list):
                for item in list { walk(item, depth + 1) }
            case .object(let o):
                if let url = o["url"]?.stringValue, !url.trimmingCharacters(in: .whitespaces).isEmpty {
                    let name = o["name"]?.stringValue ?? ""
                    let mime = o["mimeType"]?.stringValue ?? ""
                    if isImage(mime: mime, name: name) {
                        out.append(PhotoDescriptor(name: name, url: url, mimeType: mime, key: o["key"]?.stringValue ?? ""))
                    }
                } else {
                    for item in o.values { walk(item, depth + 1) }
                }
            default:
                break
            }
        }
        for value in properties.values {
            switch value {
            case .array, .object: walk(value, 0)
            default: break
            }
        }
        return out
    }

    /// What names one stored object whatever address it is reached by: the last piece of its key or URL.
    static func storageTail(_ keyOrUrl: String) -> String {
        var text = keyOrUrl
        if let q = text.firstIndex(of: "?") { text = String(text[..<q]) }
        while text.hasSuffix("/") { text.removeLast() }
        return text.split(separator: "/", omittingEmptySubsequences: false).last.map(String.init) ?? text
    }

    /// An image by its type, or by its file extension when the type is missing.
    static func isImage(mime: String, name: String) -> Bool {
        if !mime.isEmpty { return mime.lowercased().hasPrefix("image/") }
        let ext = name.split(separator: ".").last.map { String($0).lowercased() } ?? ""
        return ["jpg", "jpeg", "png", "webp", "gif", "heic", "heif", "avif"].contains(ext) && name.contains(".")
    }

    /// Everything to show. Order: files on this phone, then form photos, then layer attachments. A form photo whose file
    /// is still here is shown once, from the file. Layer attachments are read from the portal only while the layer has
    /// attachments on, the feature is on the portal and the phone is online; with no answer the strip has fewer pictures.
    static func find(_ context: PhotoContext, blobs: [BlobRecord], fileURL: (String) -> URL, fileExists: (URL) -> Bool = { FileManager.default.fileExists(atPath: $0.path) },
                     scope: AccountScope, online: Bool, hidden: Set<String> = [], listAttachments: (() async throws -> [AttachmentSummary])?) async -> [FeaturePhoto] {
        var out: [FeaturePhoto] = []
        let local = blobs
            .filter { scope.ownsBlob($0) && isImage(mime: $0.mimeType, name: $0.fileName) && fileExists(fileURL($0.id)) }
            // Layer attachments are hidden with the layer switch; form photos (a question with a key) are not.
            .filter { context.attachmentsEnabled || $0.fieldKey != nil }
        for b in local { out.append(FeaturePhoto(id: "blob:\(b.id)", name: b.fileName, source: .local(fileURL(b.id)), deletable: b.fieldKey == nil, mime: b.mimeType)) }
        let localNames = Set(local.map(\.fileName))
        var seen = Set<String>()
        for (i, d) in descriptors(context.properties).filter({ !localNames.contains($0.name) }).enumerated() {
            if seen.insert(storageTail(d.key.isEmpty ? d.url : d.key)).inserted {
                out.append(FeaturePhoto(id: "form:\(i):\(d.url)", name: d.name, source: .remote(d.url)))
            }
        }
        if context.attachmentsEnabled, context.onPortal, online, let listAttachments {
            if let rows = try? await listAttachments() {
                // One the person deleted and the portal has not heard yet stays hidden.
                for a in rows where isImage(mime: a.mime ?? "", name: a.fileName) && !hidden.contains(a.id) {
                    // The portal serves the bytes by attachment id (as the web does); the stored address is not the way in.
                    let url = PortalClient.attachmentDownloadAddress(dataLayerId: context.dataLayerId, layerKey: context.layerKey,
                                                                     globalId: context.globalId, attachmentId: a.id)
                    // A web-form record holds its photos in the record and as attachments: show each once.
                    if let stored = a.storageUrl, !seen.insert(storageTail(stored)).inserted { continue }
                    out.append(FeaturePhoto(id: "att:\(a.id)", name: a.fileName, source: .remote(url), deletable: true, mime: a.mime ?? ""))
                }
            }
        }
        return out
    }
}

/// Reading a picture into an image: from its file, or from the portal (kept in the caches folder after the first read,
/// and cleared at sign-out: private photos do not outlive the session).
final class PhotoImages {
    static let thumbEdge: CGFloat = 320
    static let largeEdge: CGFloat = 2048

    private let fetch: (String) async throws -> Data
    private let cache: URL

    init(cache: URL = PhotoImages.defaultCache, fetch: @escaping (String) async throws -> Data) {
        self.cache = cache
        self.fetch = fetch
    }

    static var defaultCache: URL {
        (FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory)
            .appendingPathComponent("feature-photos", isDirectory: true)
    }

    static func clearCache(at url: URL = PhotoImages.defaultCache) { try? FileManager.default.removeItem(at: url) }

    /// Nil when the picture is not available (offline and never opened, refused, or not an image).
    func image(_ photo: FeaturePhoto, maxEdge: CGFloat) async -> UIImage? {
        switch photo.source {
        case .local(let url):
            return await Task.detached(priority: .utility) { PhotoProcessing.downsample(url: url, maxEdge: maxEdge).map { UIImage(cgImage: $0) } }.value
        case .remote(let address):
            guard let file = await remoteFile(address) else { return nil }
            let image = await Task.detached(priority: .utility) { PhotoProcessing.downsample(url: file, maxEdge: maxEdge).map { UIImage(cgImage: $0) } }.value
            // A 200 answer that was not a picture (a proxy's error page) must not stay cached: the next open asks again.
            if image == nil { try? FileManager.default.removeItem(at: file) }
            return image
        }
    }

    private func remoteFile(_ address: String) async -> URL? {
        let name = SHA256.hash(data: Data(address.utf8)).map { String(format: "%02x", $0) }.joined()
        let file = cache.appendingPathComponent(name)
        if let size = (try? FileManager.default.attributesOfItem(atPath: file.path)[.size]) as? Int, size > 0 { return file }
        guard let data = try? await fetch(address) else { return nil }
        try? FileManager.default.createDirectory(at: cache, withIntermediateDirectories: true)
        // Written under a temporary name first, so a half-written file is never read back as a picture.
        let part = cache.appendingPathComponent(name + ".part")
        guard (try? data.write(to: part)) != nil else { return nil }
        try? FileManager.default.removeItem(at: file)
        guard (try? FileManager.default.moveItem(at: part, to: file)) != nil else { try? FileManager.default.removeItem(at: part); return nil }
        return file
    }
}
