// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Reads a form's picture from a host that is not the portal. The session carries nothing about the person: no token,
/// no cookie, no stored sign-in, no cache. It follows at most three redirects, each to an https address, and gives up
/// (nil) on anything else: a refusal, a timeout, a redirect to http, a body past `maxBytes` or a reply that is not 2xx.
/// It never throws for a bad host, so a dead picture server cannot fail what asked.
final class PictureFetcher: Sendable {
    static let maxRedirects = 3
    private let session: URLSession
    private let timeout: TimeInterval

    init(session: URLSession? = nil, timeout: TimeInterval = 10) {
        self.timeout = timeout
        if let session {
            self.session = session
        } else {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.httpCookieStorage = nil
            configuration.httpShouldSetCookies = false
            configuration.urlCredentialStorage = nil
            configuration.urlCache = nil
            configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
            configuration.timeoutIntervalForRequest = timeout
            self.session = URLSession(configuration: configuration)
        }
    }

    func fetch(_ address: String, maxBytes: Int) async -> Data? {
        guard let url = URL(string: address), url.scheme?.lowercased() == "https" else { return nil }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        request.httpShouldHandleCookies = false
        do {
            let (stream, response) = try await session.bytes(for: request, delegate: RedirectLimit())
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else { return nil }
            if response.expectedContentLength > Int64(maxBytes) { return nil }
            var data = Data()
            // Taken in pieces: appending a byte at a time to a 10 MB picture is slow.
            var piece = [UInt8]()
            piece.reserveCapacity(64 * 1024)
            for try await byte in stream {
                piece.append(byte)
                if piece.count == 64 * 1024 {
                    data.append(contentsOf: piece)
                    piece.removeAll(keepingCapacity: true)
                    if data.count > maxBytes { return nil }
                }
            }
            data.append(contentsOf: piece)
            if data.count > maxBytes { return nil }
            return data.isEmpty ? nil : data
        } catch {
            return nil
        }
    }

    /// Whether a redirect is followed: only to https, and only for the first `maxRedirects`.
    static func follows(to url: URL?, redirectsSoFar: Int) -> Bool {
        guard let url, url.scheme?.lowercased() == "https", url.host != nil else { return false }
        return redirectsSoFar < maxRedirects
    }

    /// Counts the redirects of one request and stops one that goes to http or goes on too long. A stopped redirect
    /// leaves the 3xx answer as the reply, which is not 2xx, so the picture is just not shown.
    private final class RedirectLimit: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
        private var seen = 0
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            guard PictureFetcher.follows(to: request.url, redirectsSoFar: seen) else { completionHandler(nil); return }
            seen += 1
            var next = request
            next.setValue(nil, forHTTPHeaderField: "Authorization")
            completionHandler(next)
        }
    }
}
