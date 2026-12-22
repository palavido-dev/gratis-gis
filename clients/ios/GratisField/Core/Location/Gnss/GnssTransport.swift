// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// An open link to a receiver. `chunks` yields the bytes as they arrive and finishes (or throws) when the link ends.
/// Closing it ends the stream.
protocol GnssConnection: AnyObject {
    var chunks: AsyncThrowingStream<Data, Error> { get }
    func close()
}

protocol GnssTransport {
    /// Connect, or throw with a message a person can read.
    func open(_ choice: ReceiverChoice) async throws -> GnssConnection
}

/// A message a person can read, for `LinkStatus.failed`.
struct GnssLinkError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

/// Where the person's pick is kept between launches.
protocol ReceiverStore: AnyObject {
    var choice: ReceiverChoice? { get set }
}

final class DefaultsReceiverStore: ReceiverStore {
    static let key = "app.gnssReceiver"
    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    var choice: ReceiverChoice? {
        get { defaults.data(forKey: Self.key).flatMap { try? JSONDecoder().decode(ReceiverChoice.self, from: $0) } }
        set {
            if let newValue, let data = try? JSONEncoder().encode(newValue) { defaults.set(data, forKey: Self.key) }
            else { defaults.removeObject(forKey: Self.key) }
        }
    }
}
