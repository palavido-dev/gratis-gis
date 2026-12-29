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

/// Hands one sign-in's answer to the caller exactly once. The system sheet's completion block is not guaranteed to run only
/// once (a crash report from 1.5.1 shows it running twice after the page opened the app's address, and resuming a
/// continuation a second time ends the app), so every answer after the first is dropped. Also the one place that knows
/// what each system answer means.
final class WebSignInGate: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<URL, Error>?
    /// How many answers were dropped because the first had already been given (tests read it).
    private(set) var dropped = 0

    init(_ continuation: CheckedContinuation<URL, Error>) { self.continuation = continuation }

    /// Whether the caller is still waiting.
    var isWaiting: Bool { lock.lock(); defer { lock.unlock() }; return continuation != nil }

    /// Take what the system's completion block was given.
    func handle(callback: URL?, error: Error?) {
        if let callback {
            finish(.success(callback))
        } else if let error = error as? ASWebAuthenticationSessionError, error.code == .canceledLogin {
            finish(.failure(SignInError.cancelled))
        } else {
            finish(.failure(SignInError.failed(error?.localizedDescription ?? "Sign-in failed")))
        }
    }

    func finish(_ result: Result<URL, Error>) {
        lock.lock()
        let c = continuation
        continuation = nil
        if c == nil { dropped += 1 }
        lock.unlock()
        c?.resume(with: result)
    }
}

@MainActor private final class OwnGate { var gate: WebSignInGate? }

/// ASWebAuthenticationSession: the system browser sheet that shares the phone's
/// Safari cookies, so a portal behind single sign-on signs in with one tap, and
/// that hands the `gratisgis://auth-callback` redirect straight back. No URL
/// scheme has to be registered in the app for it.
@MainActor
final class WebAuthenticator: NSObject, WebAuthenticating, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?
    private var gate: WebSignInGate?

    func authenticate(url: URL, callbackScheme: String) async throws -> URL {
        try await authenticate(url: url, callbackScheme: callbackScheme, ephemeral: false)
    }

    func authenticate(url: URL, callbackScheme: String, ephemeral: Bool) async throws -> URL {
        // A sheet still open from an earlier call is closed and its caller told, so nobody waits for ever.
        gate?.finish(.failure(SignInError.cancelled))
        session?.cancel()
        session = nil
        // This call's own gate, so a cancel that arrives late never closes a newer sign-in's sheet.
        let own = OwnGate()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<URL, Error>) in
                let gate = WebSignInGate(continuation)
                own.gate = gate
                self.gate = gate
                let s = ASWebAuthenticationSession(url: url, callbackURLScheme: callbackScheme) { callback, error in
                    gate.handle(callback: callback, error: error)
                    Task { @MainActor [weak self] in
                        // Only this call's own sheet is cleared; a newer one may already be open.
                        if let self, self.gate === gate { self.session = nil; self.gate = nil }
                    }
                }
                s.presentationContextProvider = self
                s.prefersEphemeralWebBrowserSession = ephemeral
                session = s
                if !s.start() {
                    session = nil
                    self.gate = nil
                    gate.finish(.failure(SignInError.failed("The sign-in sheet could not open")))
                }
                // Cancelled before the sheet was up: the cancel handler found nothing to close, so close it here.
                if Task.isCancelled {
                    gate.finish(.failure(SignInError.cancelled))
                    s.cancel()
                }
            }
        } onCancel: {
            // The calling task was cancelled: close the sheet; its answer then resumes the caller as cancelled.
            Task { @MainActor [weak self] in
                guard let gate = own.gate else { return }
                gate.finish(.failure(SignInError.cancelled))
                if let self, self.gate === gate { self.session?.cancel() }
            }
        }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        return scenes.flatMap(\.windows).first(where: \.isKeyWindow) ?? ASPresentationAnchor()
    }
}
