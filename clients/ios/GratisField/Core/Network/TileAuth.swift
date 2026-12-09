// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
#if canImport(MapLibre)
import MapLibre
#endif

/// Sign-in for the portal's map tile requests (Android `MapTileAuth`). MapLibre fetches tiles with its own URL session,
/// which knows nothing about the sign-in, so that session is given this protocol: a request to the portal's API gets the
/// current access token as a Bearer header, and nothing else (a basemap tile server, a presigned URL) ever sees it.
final class PortalTileAuth: URLProtocol {
    /// The access token to send to the portal's API. Asked on every request, so a refreshed or replaced session is followed.
    typealias Provider = @Sendable () async -> String?

    private static let lock = NSLock()
    private static var provider: Provider?
    private static var apiBase: String?
    private static let handledKey = "org.gratisgis.tileauth.handled"

    /// One session for every tile request (several at once, as Android's client allows 20 per host), with a delegate that
    /// never lets the token follow a redirect off the portal's API.
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpMaximumConnectionsPerHost = 20
        return URLSession(configuration: config, delegate: RedirectGuard(), delegateQueue: nil)
    }()

    static func use(provider: @escaping Provider) {
        lock.lock(); defer { lock.unlock() }
        self.provider = provider
    }

    /// The portal's API base URL, kept current by the app model; nil when no portal is connected.
    static func setApiBase(_ base: String?) {
        lock.lock(); defer { lock.unlock() }
        apiBase = base
    }

    private static func state() -> (Provider?, String?) {
        lock.lock(); defer { lock.unlock() }
        return (provider, apiBase)
    }

    /// Put this protocol on MapLibre's session. Call before the first map view is made.
    static func install(provider: @escaping Provider) {
        use(provider: provider)
        #if canImport(MapLibre)
        let config = URLSessionConfiguration.default
        config.protocolClasses = [PortalTileAuth.self] + (config.protocolClasses ?? [])
        MLNNetworkConfiguration.sharedManager.sessionConfiguration = config
        #endif
    }

    /// Whether `url` is under the portal's API: same scheme, host and port, and a path equal to the API path or below it
    /// (a string prefix would also match `/api-other/`).
    static func isApiUrl(_ url: URL, base: String?) -> Bool {
        guard let base, let b = URL(string: base) else { return false }
        guard url.scheme == b.scheme, url.host == b.host, url.port == b.port else { return false }
        let basePath = b.path.trimmingTrailingSlashes()
        return url.path == basePath || url.path.hasPrefix(basePath + "/")
    }

    /// A redirected request, without the token unless it is still the portal's API.
    static func redirected(_ request: URLRequest, apiBase: String?) -> URLRequest {
        guard let url = request.url, !isApiUrl(url, base: apiBase) else { return request }
        var out = request
        out.setValue(nil, forHTTPHeaderField: "Authorization")
        return out
    }

    /// Only the portal's own requests are taken over; every other tile request (a basemap server) is left to MapLibre's
    /// session untouched.
    override class func canInit(with request: URLRequest) -> Bool {
        guard let url = request.url, URLProtocol.property(forKey: handledKey, in: request) == nil else { return false }
        let (provider, base) = state()
        return provider != nil && isApiUrl(url, base: base)
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    private var portalTask: URLSessionDataTask?

    override func startLoading() {
        guard let provider = Self.state().0 else {
            client?.urlProtocol(self, didFailWithError: URLError(.cancelled))
            return
        }
        let original = request
        Task { [weak self] in
            var outgoing = original
            if let token = await provider() { outgoing.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
            guard let marked = (outgoing as NSURLRequest).mutableCopy() as? NSMutableURLRequest else { return }
            URLProtocol.setProperty(true, forKey: PortalTileAuth.handledKey, in: marked)
            self?.send(marked as URLRequest)
        }
    }

    private func send(_ outgoing: URLRequest) {
        portalTask = Self.session.dataTask(with: outgoing) { [weak self] data, response, error in
            guard let self else { return }
            if let response { self.client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .allowed) }
            if let data { self.client?.urlProtocol(self, didLoad: data) }
            if let error { self.client?.urlProtocol(self, didFailWithError: error) } else { self.client?.urlProtocolDidFinishLoading(self) }
        }
        portalTask?.resume()
    }

    override func stopLoading() { portalTask?.cancel() }
}

/// Drops the Authorization header from a redirect that leaves the portal's API. Apple does not promise to strip it on a
/// host change, so it is done here.
private final class RedirectGuard: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(PortalTileAuth.redirected(request, apiBase: PortalTileAuth.currentApiBase()))
    }
}

extension PortalTileAuth {
    fileprivate static func currentApiBase() -> String? { state().1 }
}
