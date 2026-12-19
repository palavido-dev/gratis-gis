// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// A collection a link or QR code points at: which portal, and which collection on it. Mirrors Android's
/// `CollectionLink`. Two spellings are read, both made by the portal's "Open in the field app" panel:
///  - `gratisgis://open?portal=https%3A%2F%2Fhost&collection=<id>`, the button on the landing page;
///  - `https://host/open-in-app/<id>`, the link and QR code itself (what the in-app scanner reads).
/// Only https portals are accepted, and the id must look like a collection id.
struct CollectionLink: Equatable, Hashable {
    let portal: String
    let collectionId: String

    private static let uuid = try! NSRegularExpression(pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

    private static func isId(_ text: String) -> Bool {
        uuid.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
    }

    static func parse(_ raw: String?) -> CollectionLink? {
        let text = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !text.isEmpty, text.count <= 2000, let parts = URLComponents(string: text) else { return nil }
        switch parts.scheme?.lowercased() {
        case "gratisgis": return fromAppLink(parts)
        case "https": return fromWebLink(parts)
        default: return nil
        }
    }

    private static func fromAppLink(_ parts: URLComponents) -> CollectionLink? {
        guard parts.host?.lowercased() == "open" else { return nil }
        let items = parts.queryItems ?? []
        func value(_ name: String) -> String? { items.first { $0.name == name }?.value }
        guard let portal = normalizePortal(value("portal")), let id = value("collection"), isId(id) else { return nil }
        return CollectionLink(portal: portal, collectionId: id.lowercased())
    }

    private static func fromWebLink(_ parts: URLComponents) -> CollectionLink? {
        let segments = parts.path.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard segments.count == 2, segments[0] == "open-in-app", isId(segments[1]) else { return nil }
        var root = URLComponents()
        root.scheme = "https"
        root.host = parts.host
        root.port = parts.port
        root.user = parts.user
        guard let portal = normalizePortal(root.string) else { return nil }
        return CollectionLink(portal: portal, collectionId: segments[1].lowercased())
    }

    /// `https://host[:port]` with no path, or nil when it is not an https address.
    static func normalizePortal(_ raw: String?) -> String? {
        let text = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard let parts = URLComponents(string: text), parts.scheme?.lowercased() == "https",
              let host = parts.host?.lowercased(), !host.isEmpty, parts.user == nil, parts.password == nil else { return nil }
        if let port = parts.port { return "https://\(host):\(port)" }
        return "https://\(host)"
    }

    /// True when two portal addresses are the same portal, ignoring case, a trailing slash and any path.
    static func samePortal(_ a: String, _ b: String) -> Bool {
        guard let x = normalizePortal(a), let y = normalizePortal(b) else { return false }
        return x == y
    }
}

/// Keeps a link that arrives while the stored session is still being restored, so the link is judged against who
/// is signed in rather than against the empty state of a cold start (a link for another portal would otherwise
/// overwrite the portal address while the session is being restored).
struct LinkHold: Equatable {
    private(set) var held: CollectionLink?

    /// The link to act on now: the link itself when the restore is over, nil when it was kept for later.
    mutating func offer(_ link: CollectionLink, restoring: Bool) -> CollectionLink? {
        if restoring {
            held = link
            return nil
        }
        return link
    }

    /// The link kept during the restore, once, when it is over.
    mutating func release() -> CollectionLink? {
        defer { held = nil }
        return held
    }
}
