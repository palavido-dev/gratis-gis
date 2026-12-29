// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The subset of the OIDC discovery document the flow needs.
struct OidcConfig: Codable, Equatable {
    let issuer: String
    let authorizationEndpoint: String
    let tokenEndpoint: String
    let endSessionEndpoint: String?
    let revocationEndpoint: String?

    init(issuer: String, authorizationEndpoint: String, tokenEndpoint: String, endSessionEndpoint: String? = nil, revocationEndpoint: String? = nil) {
        self.issuer = issuer
        self.authorizationEndpoint = authorizationEndpoint
        self.tokenEndpoint = tokenEndpoint
        self.endSessionEndpoint = endSessionEndpoint
        self.revocationEndpoint = revocationEndpoint
    }

    enum CodingKeys: String, CodingKey {
        case issuer
        case authorizationEndpoint = "authorization_endpoint"
        case tokenEndpoint = "token_endpoint"
        case endSessionEndpoint = "end_session_endpoint"
        case revocationEndpoint = "revocation_endpoint"
    }
}

/// Keycloak's token endpoint response.
struct TokenResponse: Decodable {
    let accessToken: String
    let refreshToken: String?
    let idToken: String?
    let expiresIn: Int64?
    let scope: String?

    enum CodingKeys: String, CodingKey {
        case accessToken = "access_token"
        case refreshToken = "refresh_token"
        case idToken = "id_token"
        case expiresIn = "expires_in"
        case scope
    }
}

/// What is persisted between launches. `refreshToken` is the offline token: the
/// only long-lived secret the app holds and the reason the store is the Keychain.
struct TokenSet: Codable, Equatable {
    let accessToken: String
    let refreshToken: String?
    let idToken: String?
    /// Wall-clock time when `accessToken` stops being valid.
    let expiresAt: Date
    let scope: String?

    func isFresh(now: Date, skew: TimeInterval = 30) -> Bool { now.addingTimeInterval(skew) < expiresAt }

    func replacing(refreshToken: String?) -> TokenSet {
        TokenSet(accessToken: accessToken, refreshToken: refreshToken, idToken: idToken, expiresAt: expiresAt, scope: scope)
    }

    static func from(_ r: TokenResponse, now: Date) -> TokenSet {
        TokenSet(accessToken: r.accessToken, refreshToken: r.refreshToken, idToken: r.idToken,
                 expiresAt: now.addingTimeInterval(TimeInterval(r.expiresIn ?? 300)), scope: r.scope)
    }

    /// Claims from the access token, read without verifying the signature on
    /// purpose: the token came from Keycloak over TLS and the server verifies
    /// it on every request (docs/auth-model.md, "Offline Auth").
    var claims: [String: Any]? { Self.jwtClaims(accessToken) }
    var subject: String? { claims?["sub"] as? String }
    var username: String? { claims?["preferred_username"] as? String }
    var orgRole: String? { claims?["org_role"] as? String }
    var issuer: String? { claims?["iss"] as? String }

    static func jwtClaims(_ jwt: String) -> [String: Any]? {
        let parts = jwt.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count >= 2 else { return nil }
        var b64 = String(parts[1]).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b64.count % 4 != 0 { b64.append("=") }
        guard let data = Data(base64Encoded: b64) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
}

/// The PKCE verifier and state of a sign-in that has opened the browser and not
/// yet come back. Short-lived, but it must survive the app being killed behind
/// the sign-in sheet.
struct PendingSignIn: Codable, Equatable {
    let verifier: String
    let state: String
    let issuer: String
}

enum SignInError: Error, LocalizedError, Equatable {
    case failed(String)
    /// The person closed the sign-in sheet. Not an error to show.
    case cancelled

    var errorDescription: String? {
        switch self {
        case .failed(let m): return m
        case .cancelled: return "Sign-in cancelled"
        }
    }
}
