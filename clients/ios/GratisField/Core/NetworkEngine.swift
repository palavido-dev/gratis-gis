// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The utility network tracing surface of the field engine (`network.*`), on a second engine instance so a long
/// network load never holds up form checks on the first. The engine holds one network at a time: loading another
/// replaces it. All the tracing rules live in the bundle, the same file Android runs; this only marshals.
final class NetworkEngine {
    /// Pipes, valves and structures together. Above this the phone says so instead of stalling.
    static let maxFeatures = 150_000
    static let batchSize = 2_000

    private let engine: FieldEngine

    init(engine: FieldEngine) { self.engine = engine }

    /// A second engine from the bundle in the app.
    static func load(from bundle: Bundle = Bundle(for: FieldEngine.self)) throws -> NetworkEngine {
        NetworkEngine(engine: try FieldEngine.load(from: bundle))
    }

    /// Start loading a network, dropping the one held now. Follow with `add` and then `finish`.
    func begin(key: String, config: JSONValue) async throws {
        _ = try await engine.callJSON("network.begin", .object(["key": .string(key), "config": config]))
    }

    /// One batch of features for the network being loaded. `layer` is `pipes`, `valves` or `structures`.
    func add(key: String, layer: String, features: [JSONValue]) async throws {
        _ = try await engine.callJSON("network.add", .object(["key": .string(key), "layer": .string(layer), "features": .array(features)]))
    }

    /// Build the network from everything added. The answer says how many features were not usable.
    @discardableResult
    func finish(key: String) async throws -> JSONValue {
        try await engine.callJSON("network.finish", .object(["key": .string(key)]))
    }

    func unload(key: String) async throws {
        _ = try await engine.callJSON("network.unload", .object(["key": .string(key)]))
    }

    /// Run a trace. `request` is the portal's trace request (`kind`, `at`, and so on). The answer is
    /// `{ok: true, result}` or `{ok: false, reason}`.
    func trace(key: String, request: JSONValue) async throws -> JSONValue {
        try await engine.callJSON("network.trace", .object(["key": .string(key), "request": request]))
    }

    /// The plain-words connectivity check.
    func check(key: String) async throws -> JSONValue {
        try await engine.callJSON("network.check", .object(["key": .string(key)]))
    }
}
