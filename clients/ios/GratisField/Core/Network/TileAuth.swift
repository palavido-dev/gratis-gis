// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
#if canImport(MapLibre)
import MapLibre
#endif

/// Sign-in for the portal's map tile requests (Android `MapTileAuth`). MapLibre fetches tiles with its own URL session,
/// which knows nothing about the sign-in, so that session is given this protocol: a request to the portal's API gets the
/// current access token as a Bearer header, and nothing else (a basemap tile server, a presigned URL) ever sees it.
final class PortalTileAuth: URLProtocol {
    /// The token for a URL that is the portal's own API, else nil. Asked on every request, so a refreshed or replaced
    /// session is followed.
    typealias Provider = @Sendable (URL) async -> String?

    private static let lock = NSLock()
    private static var provider: Provider?
    private static let handledKey = "org.gratisgis.tileauth.handled"

    static func use(_ provider: @escaping Provider) {
        lock.lock(); defer { lock.unlock() }
        self.provider = provider
    }

    private static func currentProvider() -> Provider? {
        lock.lock(); defer { lock.unlock() }
        return provider
    }

    /// Put this protocol on MapLibre's session. Call before the first map view is made; later calls only replace the
    /// provider.
    static func install(provider: @escaping Provider) {
        use(provider)
        #if canImport(MapLibre)
        let config = URLSessionConfiguration.default
        config.protocolClasses = [PortalTileAuth.self] + (config.protocolClasses ?? [])
        MLNNetworkConfiguration.sharedManager.sessionConfiguration = config
        #endif
    }

    override class func canInit(with request: URLRequest) -> Bool {
        guard let url = request.url, url.scheme == "https" || url.scheme == "http",
              URLProtocol.property(forKey: handledKey, in: request) == nil else { return false }
        return currentProvider() != nil
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    private var task: URLSessionDataTask?

    override func startLoading() {
        guard let url = request.url, let provider = Self.currentProvider() else {
            client?.urlProtocol(self, didFailWithError: URLError(.cancelled))
            return
        }
        let original = request
        Task { [weak self] in
            var outgoing = original
            if let token = await provider(url) { outgoing.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
            guard let marked = (outgoing as NSURLRequest).mutableCopy() as? NSMutableURLRequest else { return }
            URLProtocol.setProperty(true, forKey: PortalTileAuth.handledKey, in: marked)
            self?.send(marked as URLRequest)
        }
    }

    private func send(_ outgoing: URLRequest) {
        task = URLSession(configuration: .ephemeral).dataTask(with: outgoing) { [weak self] data, response, error in
            guard let self else { return }
            if let response { self.client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .allowed) }
            if let data { self.client?.urlProtocol(self, didLoad: data) }
            if let error { self.client?.urlProtocol(self, didFailWithError: error) } else { self.client?.urlProtocolDidFinishLoading(self) }
        }
        task?.resume()
    }

    override func stopLoading() { task?.cancel() }
}
