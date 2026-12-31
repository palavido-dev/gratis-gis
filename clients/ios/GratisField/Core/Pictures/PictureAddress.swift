// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Where a picture in a form comes from, and how it may be fetched. Same rules as Android's `PictureAddress`.
enum PictureSource: Equatable {
    /// A `data:` address: the bytes are in the address itself.
    case inline(Data)
    /// The portal's own API address: fetched with the signed-in client.
    case portal(String)
    /// Any other https address: fetched with a session that carries no token, cookie or other credential.
    case plain(String)
    /// Not fetched: http, a path without a leading slash, another scheme, or nothing. The form shows its placeholder.
    case refused
}

/// Sorts the address an author typed for a picture, as the web would read it (the web page sets it as an image source):
/// a `data:` image is the picture itself, `//host/x` and `/path` resolve against the portal, `https:` is fetched.
/// `http:` is refused (the apps talk https only) and so is anything the web could not resolve without knowing the page's
/// own path. Only an address under the portal's API gets the signed-in client; no other host sees the token.
enum PictureAddress {
    static func classify(_ address: String?, apiBaseUrl: String, maxBytes: Int) -> PictureSource {
        let a = (address ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if a.isEmpty { return .refused }
        if a.lowercased().hasPrefix("data:") { return inline(a, maxBytes: maxBytes) }
        let absolute: String
        if a.lowercased().hasPrefix("https://") {
            absolute = a
        } else if a.hasPrefix("//") {
            absolute = "https:" + a
        } else if a.hasPrefix("/") {
            guard let origin = origin(apiBaseUrl) else { return .refused }
            absolute = origin + a
        } else {
            return .refused
        }
        guard let url = URL(string: absolute), url.scheme?.lowercased() == "https", url.host != nil else { return .refused }
        // The signed-in client's own check decides what is the portal's: same scheme, host and port, under the API.
        return PortalClient.isApiUrl(url, apiBase: apiBaseUrl) ? .portal(absolute) : .plain(absolute)
    }

    /// `scheme://host:port` of the portal's API (the port left out when it is the scheme's own), or nil.
    private static func origin(_ apiBaseUrl: String) -> String? {
        guard let base = URL(string: apiBaseUrl), let scheme = base.scheme, let host = base.host else { return nil }
        return "\(scheme)://\(host)\(base.port.map { ":\($0)" } ?? "")"
    }

    private static func inline(_ address: String, maxBytes: Int) -> PictureSource {
        guard let comma = address.firstIndex(of: ",") else { return .refused }
        let head = address[address.index(address.startIndex, offsetBy: 5)..<comma].lowercased()
        let parts = head.split(separator: ";").map(String.init)
        // Only a base64 picture of a kind the phones can draw. SVG is text and is not drawn.
        guard let kind = parts.first, kind.hasPrefix("image/"), kind != "image/svg+xml", parts.contains("base64") else { return .refused }
        let payload = String(address[address.index(after: comma)...]).removingPercentEncoding ?? ""
        // Base64 is 4 characters for 3 bytes, so the size is known before anything is decoded.
        if payload.utf8.count * 3 / 4 > maxBytes { return .refused }
        guard let bytes = Data(base64Encoded: payload, options: .ignoreUnknownCharacters), !bytes.isEmpty, bytes.count <= maxBytes else { return .refused }
        return .inline(bytes)
    }
}
