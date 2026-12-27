// SPDX-License-Identifier: AGPL-3.0-or-later
import AuthenticationServices
import UIKit

/// Opens the authorization URL in the system's sign-in sheet and returns the
/// redirect. A protocol so the app model can be tested without a screen.
protocol WebAuthenticating {
    @MainActor func authenticate(url: URL, callbackScheme: String) async throws -> URL
    /// `ephemeral` opens a private session that shares no cookies with Safari, for a sign-in that must not be carried over
    /// from the last person's browser session.
    @MainActor func authenticate(url: URL, callbackScheme: String, ephemeral: Bool) async throws -> URL
}

extension WebAuthenticating {
    @MainActor func authenticate(url: URL, callbackScheme: String, ephemeral: Bool) async throws -> URL {
        try await authenticate(url: url, callbackScheme: callbackScheme)
    }
}

/// ASWebAuthenticationSession: the system browser sheet that shares the phone's
/// Safari cookies, so a portal behind single sign-on signs in with one tap, and
/// that hands the `gratisgis://auth-callback` redirect straight back. No URL
/// scheme has to be registered in the app for it.
@MainActor
final class WebAuthenticator: NSObject, WebAuthenticating, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?

    func authenticate(url: URL, callbackScheme: String) async throws -> URL {
        try await authenticate(url: url, callbackScheme: callbackScheme, ephemeral: false)
    }

    func authenticate(url: URL, callbackScheme: String, ephemeral: Bool) async throws -> URL {
        try await withCheckedThrowingContinuation { continuation in
            let s = ASWebAuthenticationSession(url: url, callbackURLScheme: callbackScheme) { [weak self] callback, error in
                self?.session = nil
                if let callback {
                    continuation.resume(returning: callback)
                } else if let error = error as? ASWebAuthenticationSessionError, error.code == .canceledLogin {
                    continuation.resume(throwing: SignInError.cancelled)
                } else {
                    continuation.resume(throwing: SignInError.failed(error?.localizedDescription ?? "Sign-in failed"))
                }
            }
            s.presentationContextProvider = self
            s.prefersEphemeralWebBrowserSession = ephemeral
            session = s
            if !s.start() {
                session = nil
                continuation.resume(throwing: SignInError.failed("The sign-in sheet could not open"))
            }
        }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        return scenes.flatMap(\.windows).first(where: \.isKeyWindow) ?? ASPresentationAnchor()
    }
}
