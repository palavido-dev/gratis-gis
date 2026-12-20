// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import Security

/// Persistence for the session. A protocol so the tests use memory.
protocol TokenStore: AnyObject {
    func load() -> TokenSet?
    func save(_ tokens: TokenSet)
    func clear()
    func loadPending() -> PendingSignIn?
    func savePending(_ pending: PendingSignIn?)
}

final class InMemoryTokenStore: TokenStore {
    private var tokens: TokenSet?
    private var pending: PendingSignIn?
    func load() -> TokenSet? { tokens }
    func save(_ tokens: TokenSet) { self.tokens = tokens }
    func clear() { tokens = nil }
    func loadPending() -> PendingSignIn? { pending }
    func savePending(_ pending: PendingSignIn?) { self.pending = pending }
}

/// Tokens in the Keychain, readable after the first unlock so a background sync
/// can refresh, and never copied to another device or a backup.
///
/// The Keychain outlives the app on iOS (Android's store is wiped with the app),
/// so `wipeOnFreshInstall` clears it the first time a new install runs. Without
/// that, deleting and reinstalling would sign a stranger in as the last user.
final class KeychainTokenStore: TokenStore {
    private let service: String
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    init(service: String = "org.gratisgis.field.auth") { self.service = service }

    private enum Account {
        static let tokens = "tokens"
        static let pending = "pending"
    }

    func load() -> TokenSet? { read(Account.tokens).flatMap { try? decoder.decode(TokenSet.self, from: $0) } }
    func save(_ tokens: TokenSet) { if let data = try? encoder.encode(tokens) { write(Account.tokens, data) } }
    func clear() { delete(Account.tokens) }
    func loadPending() -> PendingSignIn? { read(Account.pending).flatMap { try? decoder.decode(PendingSignIn.self, from: $0) } }

    func savePending(_ pending: PendingSignIn?) {
        if let pending, let data = try? encoder.encode(pending) { write(Account.pending, data) } else { delete(Account.pending) }
    }

    /// Call once at launch with the app's defaults.
    func wipeOnFreshInstall(defaults: UserDefaults = .standard) {
        let key = "app.installMarker"
        guard defaults.object(forKey: key) == nil else { return }
        clear()
        savePending(nil)
        defaults.set(true, forKey: key)
    }

    /// True once a Keychain write has failed, so the app can say so instead of failing silently.
    private(set) var lastWriteFailed = false

    private func query(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
    }

    private func read(_ account: String) -> Data? {
        var q = query(account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: AnyObject?
        return SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess ? out as? Data : nil
    }

    private func write(_ account: String, _ data: Data) {
        delete(account)
        var q = query(account)
        q[kSecValueData as String] = data
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        var status = SecItemAdd(q as CFDictionary, nil)
        if status == errSecDuplicateItem {
            status = SecItemUpdate(query(account) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        }
        // A save that fails would sign the person out at the next launch with no word, so it is recorded.
        if status != errSecSuccess { lastWriteFailed = true }
    }

    private func delete(_ account: String) {
        SecItemDelete(query(account) as CFDictionary)
    }
}
