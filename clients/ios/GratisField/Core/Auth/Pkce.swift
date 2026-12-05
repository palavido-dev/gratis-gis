// SPDX-License-Identifier: AGPL-3.0-or-later
import CryptoKit
import Foundation

/// RFC 7636. Pure, so it is unit tested without a device.
enum Pkce {
    /// 32 random bytes, base64url without padding: 43 characters, all in the unreserved set the RFC requires.
    static func newVerifier() -> String { base64Url(randomBytes(32)) }

    /// `S256`: base64url(sha256(ascii(verifier))).
    static func challenge(for verifier: String) -> String {
        base64Url(Data(SHA256.hash(data: Data(verifier.utf8))))
    }

    /// Opaque state to bind the redirect to the request that opened it.
    static func newState() -> String { base64Url(randomBytes(16)) }

    static func base64Url(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private static func randomBytes(_ count: Int) -> Data {
        var bytes = [UInt8](repeating: 0, count: count)
        let status = SecRandomCopyBytes(kSecRandomDefault, count, &bytes)
        precondition(status == errSecSuccess, "the system random source failed")
        return Data(bytes)
    }
}
