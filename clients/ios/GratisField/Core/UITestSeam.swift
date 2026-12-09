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
#endif
