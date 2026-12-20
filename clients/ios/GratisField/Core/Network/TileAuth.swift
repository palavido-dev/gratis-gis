// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import os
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

    /// One session for every tile request (several at once, as Android's client allows 20 per host). Its delegate hands each
    /// piece of a response to the request that asked for it as it arrives, and never lets the token follow a redirect off the
    /// portal's API. Nothing is buffered here: a hosted basemap is a range read of a very large archive, and holding a whole
    /// answer back until it ended made the map wait for bytes it never needed.
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpMaximumConnectionsPerHost = 20
        // A file this big must never be kept by the URL cache, whatever the server's headers say.
        config.urlCache = nil
        return URLSession(configuration: config, delegate: TileSessionDelegate.shared, delegateQueue: nil)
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
        guard !PortalClient.hasDotSegment(url) else { return false }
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

    // Everything below runs for one request. The client must be told about progress on the thread that called
    // `startLoading`, in its run-loop modes (Apple's own sample does the same), so that thread and those modes are kept;
    // `stopped` and `portalTask` are read from other threads and share one lock.
    private let stateLock = NSLock()
    private var portalTask: URLSessionDataTask?
    private var stopped = false
    private var clientThread: Thread = .current
    private var modes: [String] = [RunLoop.Mode.default.rawValue]
    private var began = Date()
    private var bytes = 0

    override func startLoading() {
        clientThread = .current
        if let mode = RunLoop.current.currentMode?.rawValue, mode != RunLoop.Mode.default.rawValue { modes = [RunLoop.Mode.default.rawValue, mode] }
        began = Date()
        guard let provider = Self.state().0 else {
            onClientThread { $0.client?.urlProtocol($0, didFailWithError: URLError(.cancelled)) }
            return
        }
        let original = request
        let range = original.value(forHTTPHeaderField: "Range") ?? "-"
        TileLog.add("start \(original.httpMethod ?? "GET") \(original.url?.path ?? "?") range \(range)")
        Task { [weak self] in
            var outgoing = original
            let tokenStart = Date()
            let token = await provider()
            if let token { outgoing.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
            TileLog.add("token \(token == nil ? "none" : "ready") in \(Int(Date().timeIntervalSince(tokenStart) * 1000)) ms")
            guard let marked = (outgoing as NSURLRequest).mutableCopy() as? NSMutableURLRequest else { return }
            URLProtocol.setProperty(true, forKey: PortalTileAuth.handledKey, in: marked)
            self?.send(marked as URLRequest)
        }
    }

    private func send(_ outgoing: URLRequest) {
        stateLock.lock()
        // Cancelled while the token was being fetched: nothing is sent and nobody is called back.
        if stopped {
            stateLock.unlock()
            TileLog.add("cancelled before it was sent")
            return
        }
        let task = Self.session.dataTask(with: outgoing)
        TileSessionDelegate.shared.register(task, for: self)
        portalTask = task
        stateLock.unlock()
        task.resume()
    }

    override func stopLoading() {
        stateLock.lock()
        stopped = true
        let task = portalTask
        portalTask = nil
        stateLock.unlock()
        if let task { TileSessionDelegate.shared.forget(task) }
        task?.cancel()
    }

    private final class Block: NSObject {
        let run: (PortalTileAuth) -> Void
        init(_ run: @escaping (PortalTileAuth) -> Void) { self.run = run }
    }

    /// Run `body` on the thread that started this request, unless the request was stopped.
    private func onClientThread(_ body: @escaping (PortalTileAuth) -> Void) {
        perform(#selector(runOnClientThread(_:)), on: clientThread, with: Block(body), waitUntilDone: false, modes: modes)
    }

    @objc private func runOnClientThread(_ block: Block) {
        stateLock.lock(); let done = stopped; stateLock.unlock()
        if !done { block.run(self) }
    }

    fileprivate func received(_ response: URLResponse) {
        let http = response as? HTTPURLResponse
        // Ranged answers are pieces of a large archive; they are never stored.
        let ranged = http?.statusCode == 206
        let ms = Int(Date().timeIntervalSince(began) * 1000)
        TileLog.add("response \(http?.statusCode ?? 0) range \(http?.value(forHTTPHeaderField: "Content-Range") ?? "-") after \(ms) ms")
        onClientThread { $0.client?.urlProtocol($0, didReceive: response, cacheStoragePolicy: ranged ? .notAllowed : .allowed) }
    }
    fileprivate func received(_ data: Data) {
        bytes += data.count
        onClientThread { $0.client?.urlProtocol($0, didLoad: data) }
    }
    fileprivate func finished(_ error: Error?) {
        let ms = Int(Date().timeIntervalSince(began) * 1000)
        TileLog.add(error == nil ? "finished \(bytes) bytes in \(ms) ms" : "failed after \(ms) ms: \(error!.localizedDescription)")
        onClientThread {
            if let error { $0.client?.urlProtocol($0, didFailWithError: error) } else { $0.client?.urlProtocolDidFinishLoading($0) }
        }
    }
}

/// The last tile events (start, token wait, response, finish), kept for the Account "Check hosted basemap" action and
/// written to the system log, so a slow map on a phone can be read afterwards.
enum TileLog {
    private static let lock = NSLock()
    private static var lines: [String] = []
    private static let logger = Logger(subsystem: "org.gratisgis.field", category: "tiles")

    static func add(_ line: String) {
        logger.debug("\(line, privacy: .public)")
        lock.lock(); defer { lock.unlock() }
        lines.append(line)
        if lines.count > 60 { lines.removeFirst(lines.count - 60) }
    }

    static func recent(_ n: Int = 12) -> [String] {
        lock.lock(); defer { lock.unlock() }
        return Array(lines.suffix(n))
    }
}

/// The access token for a tile request, within a short budget: a refresh waiting on a slow or unreachable sign-in host
/// must not hold every tile for 20 to 40 seconds. When no fresh token is ready in time the one held now is sent, and a
/// 401 for it lets the normal refresh path take over.
enum TileTokenBudget {
    private final class Once: @unchecked Sendable {
        private let lock = NSLock()
        private var cont: CheckedContinuation<String?, Never>?
        init(_ cont: CheckedContinuation<String?, Never>) { self.cont = cont }
        func resume(_ value: String?) {
            lock.lock(); let c = cont; cont = nil; lock.unlock()
            c?.resume(returning: value)
        }
    }

    static func token(seconds: Double, fresh: @escaping @Sendable () async -> String?,
                      fallback: @escaping @Sendable () async -> String?) async -> String? {
        await withCheckedContinuation { (cont: CheckedContinuation<String?, Never>) in
            let once = Once(cont)
            Task { once.resume(await fresh()) }
            Task {
                try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
                once.resume(await fallback())
            }
        }
    }
}

/// Passes what a tile request's task receives, as it arrives, to the protocol instance that made it, and keeps the token
/// from a redirect that leaves the portal's API.
private final class TileSessionDelegate: NSObject, URLSessionDataDelegate {
    static let shared = TileSessionDelegate()
    private let lock = NSLock()
    private var owners: [Int: PortalTileAuth] = [:]

    func register(_ task: URLSessionTask, for owner: PortalTileAuth) {
        lock.lock(); defer { lock.unlock() }
        owners[task.taskIdentifier] = owner
    }
    func forget(_ task: URLSessionTask) {
        lock.lock(); defer { lock.unlock() }
        owners[task.taskIdentifier] = nil
    }
    private func owner(_ task: URLSessionTask) -> PortalTileAuth? {
        lock.lock(); defer { lock.unlock() }
        return owners[task.taskIdentifier]
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        owner(dataTask)?.received(response)
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        owner(dataTask)?.received(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let o = owner(task)
        forget(task)
        o?.finished(error)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(PortalTileAuth.redirected(request, apiBase: PortalTileAuth.currentApiBase()))
    }
}

extension PortalTileAuth {
    fileprivate static func currentApiBase() -> String? { state().1 }
}
