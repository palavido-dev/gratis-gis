// SPDX-License-Identifier: AGPL-3.0-or-later
#if DEBUG
import Foundation
import SwiftUI

/// What the simulator UI tests need from the app, and nothing else. Active only in a Debug build launched with
/// the environment variable `GG_UITEST=1` (the XCUITest target sets it). The Release archive that goes to
/// TestFlight compiles all of this out.
///
/// Two things differ from a normal launch:
///  - Every launch starts clean: the app's defaults and its Application Support folder are emptied, and the
///    session is kept in memory, so one test cannot leak into the next.
///  - The system sign-in sheet (ASWebAuthenticationSession) cannot be driven by a test, so a stand-in answers
///    the authorization URL with a redirect at once. Discovery, PKCE, the state check and the token exchange
///    still run for real, against the fixture portal.
enum UITestSeam {
    static var isActive: Bool { ProcessInfo.processInfo.environment["GG_UITEST"] == "1" }

    /// Set by the collection page screenshot test: which state of the page to draw, in place of the app.
    static var collectionPageKey: String? {
        guard isActive, let key = ProcessInfo.processInfo.environment["GG_UITEST_COLLECTION_PAGE"], !key.isEmpty else { return nil }
        return key
    }

    /// The colour scheme the collection page test asks for. The app's own theme setting would otherwise win.
    static var collectionPageScheme: ColorScheme? {
        guard collectionPageKey != nil else { return nil }
        return ProcessInfo.processInfo.environment["GG_UITEST_DARK"] == "1" ? .dark : .light
    }

    @MainActor
    static func makeModel() -> AppModel {
        // The app's own requests to the fixture portal must not depend on the simulator's trust store (see below).
        URLProtocol.registerClass(LocalhostTrustProtocol.self)
        let env = ProcessInfo.processInfo.environment
        if let id = Bundle.main.bundleIdentifier { UserDefaults.standard.removePersistentDomain(forName: id) }
        let fm = FileManager.default
        // GG_UITEST_KEEP_DATA=1: a test that closes the app and opens it again keeps what the first run saved (the database
        // and the files), so it can look at that work after something else has changed. The sign-in starts over either way.
        if env["GG_UITEST_KEEP_DATA"] != "1", let support = try? fm.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: false) {
            try? fm.removeItem(at: support.appendingPathComponent("GratisGIS", isDirectory: true))
        }
        let auth = AuthSession(store: InMemoryTokenStore())
        // The store screenshot run (.github/workflows/store-screenshots.yml) signs in to the public demo with its
        // tester account instead of the fixture portal, and keeps anything the test submits from leaving the device.
        let web: WebAuthenticating
        if let user = env["GG_DEMO_USER"], let password = env["GG_DEMO_PASSWORD"], !user.isEmpty, !password.isEmpty {
            web = DemoWebAuthenticator(user: user, password: password)
            if env["GG_DEMO_BLOCK_WRITES"] == "1" { URLProtocol.registerClass(BlockedWritesProtocol.self) }
        } else {
            web = FixtureWebAuthenticator()
        }
        let model: AppModel
        do {
            model = AppModel(auth: auth, web: web, database: try FieldDatabase.openDefault())
        } catch {
            model = AppModel(auth: auth, web: web, storageError: String(describing: error))
        }
        keepTheFixFresh(model)
        // GG_UITEST_FORGET_COLLECTIONS=1: at launch, drop every collection the phone holds (its layers and records) but keep the
        // work saved for it, which is the state a removed collection leaves behind a draft saved after the removal.
        if env["GG_UITEST_FORGET_COLLECTIONS"] == "1" {
            let db = model.database
            // Nothing waits for this drop: the sign-in takes seconds before any screen reads a collection, and the drop takes
            // milliseconds, so it is done by the time the list is drawn. Only a Debug build with this variable ever runs it.
            Task { for c in (try? await db.allCollections()) ?? [] { try? await db.deleteCollection(id: c.id) } }
        }
        return model
    }

    /// The simulator's location never moves, so CoreLocation sends one fix and then nothing, and a fix older than ten
    /// seconds is not a position on a route or a place to capture at. A real phone sends fixes all the time; here the
    /// last one is renewed each second, at the same place and accuracy, so a screen that waits for a live fix gets one.
    @MainActor
    private static func keepTheFixFresh(_ model: AppModel) {
        Task { @MainActor in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                guard model.location.permission == .granted, var fix = model.location.fix, fix.gnss == nil else { continue }
                fix.elapsedMs = GpsFix.nowElapsedMs()
                fix.fixAtMs = Int64(Date().timeIntervalSince1970 * 1000)
                model.location.ingest(fix)
            }
        }
    }
}

/// Answers the authorization request the way a signed-in browser would: the redirect with a code and the same state.
struct FixtureWebAuthenticator: WebAuthenticating {
    @MainActor
    func authenticate(url: URL, callbackScheme: String) async throws -> URL {
        let state = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "state" })?.value ?? ""
        guard let redirect = URL(string: "\(AuthSession.redirectUri)?code=fixture-code&state=\(AuthSession.formEncode(state))") else {
            throw SignInError.failed("The fixture redirect is not a web address")
        }
        return redirect
    }
}

/// Signs in the way the system sheet would, without the sheet: loads the authorization URL, fills Keycloak's login form
/// with the account from the environment and returns the redirect it ends in. PKCE, the state check and the token
/// exchange still run in the app. The account is the demo's public tester account, handed in by the workflow from a
/// repository secret; it is never in the source.
struct DemoWebAuthenticator: WebAuthenticating {
    let user: String
    let password: String

    private final class NoRedirects: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    @MainActor
    func authenticate(url: URL, callbackScheme: String) async throws -> URL {
        // The password goes only to the GratisGIS demo's own hosts, whatever portal address was typed.
        func allowed(_ u: URL) -> Bool { u.scheme == "https" && (u.host == "gratisgis.org" || (u.host?.hasSuffix(".gratisgis.org") ?? false)) }
        guard allowed(url) else { throw SignInError.failed("Store screenshots only sign in to gratisgis.org") }
        let delegate = NoRedirects()
        let session = URLSession(configuration: .ephemeral, delegate: delegate, delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }

        func follow(_ first: URLRequest) async throws -> (Data, HTTPURLResponse) {
            var request = first
            for _ in 0..<8 {
                let (data, response) = try await session.data(for: request)
                guard let http = response as? HTTPURLResponse else { throw SignInError.failed("No answer from the sign-in page") }
                if (300..<400).contains(http.statusCode), let location = http.value(forHTTPHeaderField: "Location") {
                    if location.hasPrefix("\(callbackScheme)://") { return (data, http) }
                    guard let next = URL(string: location, relativeTo: request.url)?.absoluteURL else { throw SignInError.failed("Bad redirect") }
                    request = URLRequest(url: next)
                    continue
                }
                return (data, http)
            }
            throw SignInError.failed("Too many redirects on the sign-in page")
        }

        let (page, first) = try await follow(URLRequest(url: url))
        guard first.statusCode == 200, let html = String(data: page, encoding: .utf8),
              let formTag = html.range(of: "<form[^>]*(id=\"kc-form-login\"|login-actions/authenticate)[^>]*>", options: .regularExpression),
              let actionRange = html[formTag].range(of: "action=\"[^\"]+\"", options: .regularExpression) else {
            throw SignInError.failed("The sign-in page did not show a login form")
        }
        let action = html[formTag][actionRange].dropFirst(8).dropLast()
            .replacingOccurrences(of: "&amp;", with: "&")
        guard let post = URL(string: action, relativeTo: url)?.absoluteURL, allowed(post) else { throw SignInError.failed("Bad login form address") }
        var request = URLRequest(url: post)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        func enc(_ s: String) -> String { s.addingPercentEncoding(withAllowedCharacters: allowed) ?? s }
        request.httpBody = Data("username=\(enc(user))&password=\(enc(password))&credentialId=".utf8)

        // The POST answers with a redirect chain that ends at the app's redirect address.
        var current = request
        for _ in 0..<8 {
            let (_, response) = try await session.data(for: current)
            guard let http = response as? HTTPURLResponse, let location = http.value(forHTTPHeaderField: "Location") else {
                throw SignInError.failed("Sign-in did not end at the app's redirect. Wrong password, a required action on the account, or a changed login page.")
            }
            if location.hasPrefix("\(callbackScheme)://"), let done = URL(string: location) { return done }
            guard let next = URL(string: location, relativeTo: current.url)?.absoluteURL else { throw SignInError.failed("Bad redirect") }
            current = URLRequest(url: next)
        }
        throw SignInError.failed("Too many redirects after signing in")
    }
}

/// While the store screenshots are taken against the public demo, a record the test submits must not reach it. This
/// refuses every request that is not a read (the same as having no connection), so the record waits in the Outbox
/// and the Outbox can be photographed. Reads and the sign-in server's own endpoints (token exchange and refresh) pass.
final class BlockedWritesProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool {
        guard UITestSeam.isActive, let method = request.httpMethod?.uppercased(), method != "GET", method != "HEAD" else { return false }
        // Everything that is not a read is refused, except the sign-in server's endpoints.
        return !(request.url?.path ?? "").contains("/protocol/openid-connect/")
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
    }

    override func stopLoading() {}
}

/// The simulator is told to trust the fixture portal's throwaway certificate, but on a busy runner it sometimes stops
/// accepting it after the first requests (the fixture then logs `CERTIFICATE_UNKNOWN` handshakes and sign-in times out).
/// This stand-in carries the app's own requests to `https://localhost` itself and accepts that host's certificate, so a
/// UI test no longer depends on the simulator's trust store. It does nothing for any other host, and it exists only in a
/// Debug build launched with `GG_UITEST=1`: the Release archive compiles it out.
final class LocalhostTrustProtocol: URLProtocol, URLSessionDataDelegate {
    private static let handled = "org.gratisgis.field.localhost-trust.handled"
    /// The fixture answers on both names: the certificate also covers 127.0.0.1, which the sign-in confirmation test types
    /// as the portal address so that it differs from the sign-in server's name (localhost).
    private static let fixtureHosts: Set<String> = ["localhost", "127.0.0.1"]
    private var carried: URLSessionDataTask?
    private var carrier: URLSession?

    override class func canInit(with request: URLRequest) -> Bool {
        UITestSeam.isActive && Self.fixtureHosts.contains(request.url?.host ?? "") && URLProtocol.property(forKey: handled, in: request) == nil
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let marked = (request as NSURLRequest).mutableCopy() as? NSMutableURLRequest else { return }
        URLProtocol.setProperty(true, forKey: Self.handled, in: marked)
        let session = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: nil)
        carrier = session
        let work = session.dataTask(with: marked as URLRequest)
        carried = work
        work.resume()
    }

    override func stopLoading() {
        carried?.cancel()
        carrier?.invalidateAndCancel()
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        // Only the fixture's own address; anything else gets the system's normal answer.
        if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
           Self.fixtureHosts.contains(challenge.protectionSpace.host), let trust = challenge.protectionSpace.serverTrust {
            completionHandler(.useCredential, URLCredential(trust: trust))
        } else {
            completionHandler(.performDefaultHandling, nil)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        client?.urlProtocol(self, didLoad: data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        client?.urlProtocol(self, wasRedirectedTo: request, redirectResponse: response)
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let error { client?.urlProtocol(self, didFailWithError: error) } else { client?.urlProtocolDidFinishLoading(self) }
    }
}
#else
/// A Release build (the TestFlight archive) has no test hooks. The few places in the app that ask whether a UI test
/// is running still compile, and always get "no", so every test-only branch does nothing. Everything else in this
/// file stays out of a Release build.
enum UITestSeam {
    static var isActive: Bool { false }
}
#endif
