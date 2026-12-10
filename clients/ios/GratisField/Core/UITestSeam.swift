// SPDX-License-Identifier: AGPL-3.0-or-later
#if DEBUG
import Foundation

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

    @MainActor
    static func makeModel() -> AppModel {
        // The app's own requests to the fixture portal must not depend on the simulator's trust store (see below).
        URLProtocol.registerClass(LocalhostTrustProtocol.self)
        if let id = Bundle.main.bundleIdentifier { UserDefaults.standard.removePersistentDomain(forName: id) }
        let fm = FileManager.default
        if let support = try? fm.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: false) {
            try? fm.removeItem(at: support.appendingPathComponent("GratisGIS", isDirectory: true))
        }
        let auth = AuthSession(store: InMemoryTokenStore())
        do {
            return AppModel(auth: auth, web: FixtureWebAuthenticator(), database: try FieldDatabase.openDefault())
        } catch {
            return AppModel(auth: auth, web: FixtureWebAuthenticator(), storageError: String(describing: error))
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

/// The simulator is told to trust the fixture portal's throwaway certificate, but on a busy runner it sometimes stops
/// accepting it after the first requests (the fixture then logs `CERTIFICATE_UNKNOWN` handshakes and sign-in times out).
/// This stand-in carries the app's own requests to `https://localhost` itself and accepts that host's certificate, so a
/// UI test no longer depends on the simulator's trust store. It does nothing for any other host, and it exists only in a
/// Debug build launched with `GG_UITEST=1`: the Release archive compiles it out.
final class LocalhostTrustProtocol: URLProtocol, URLSessionDataDelegate {
    private static let handled = "org.gratisgis.field.localhost-trust.handled"
    private var carried: URLSessionDataTask?
    private var carrier: URLSession?

    override class func canInit(with request: URLRequest) -> Bool {
        UITestSeam.isActive && request.url?.host == "localhost" && URLProtocol.property(forKey: handled, in: request) == nil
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
           challenge.protectionSpace.host == "localhost", let trust = challenge.protectionSpace.serverTrust {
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
#endif
