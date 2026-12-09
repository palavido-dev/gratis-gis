// SPDX-License-Identifier: AGPL-3.0-or-later
import CryptoKit
import Foundation
import JavaScriptCore

/// What `engine-version.json` says about the bundle, and what the bundle
/// says about itself through `engine.info`.
struct EngineInfo {
    let engineVersion: Int
    let sha256: String
    let bytes: Int
    let functions: [String]
}

enum FieldEngineError: Error, CustomStringConvertible {
    case missingResource(String)
    case badManifest(String)
    case hashMismatch(expected: String, actual: String)
    case scriptFailed(String)
    case badEnvelope(String)

    var description: String {
        switch self {
        case .missingResource(let n): return "Missing app resource \(n). Build the engine bundle first (see clients/ios/README.md)."
        case .badManifest(let m): return "engine-version.json: \(m)"
        case .hashMismatch(let e, let a): return "Engine bundle hash mismatch: manifest \(e), file \(a)"
        case .scriptFailed(let m): return "Engine script failed: \(m)"
        case .badEnvelope(let m): return "Engine returned something that is not an envelope: \(m)"
        }
    }
}

/// One engine call's answer. Engine-side errors come back as data, the same
/// as on Android: `call` never throws on the JavaScript side.
enum EngineResult {
    case ok(Any)
    case failure(code: String, message: String)
}

/// The host for the field engine bundle (`packages/field-engine`), the same
/// file the Android app runs in QuickJS. A thin marshalling layer over the
/// one entry point, `GratisFieldEngine.call(name, argsJson)`. It decides
/// nothing about a form or a record: if a decision is needed, it goes in the
/// bundle, not here.
///
/// Construction checks the bundle's SHA-256 against `engine-version.json`,
/// so an app can never run an engine other than the one it was built with.
/// Every call goes through one serial queue: a JSContext is not thread safe.
final class FieldEngine {
    private let context: JSContext
    private let queue = DispatchQueue(label: "org.gratisgis.field.engine")
    private(set) var info: EngineInfo

    static let bundleName = "gratis-field-engine"
    static let manifestName = "engine-version"

    static func load(from bundle: Bundle = Bundle(for: FieldEngine.self)) throws -> FieldEngine {
        guard let jsURL = bundle.url(forResource: bundleName, withExtension: "js") else {
            throw FieldEngineError.missingResource("\(bundleName).js")
        }
        guard let manifestURL = bundle.url(forResource: manifestName, withExtension: "json") else {
            throw FieldEngineError.missingResource("\(manifestName).json")
        }
        let js = try Data(contentsOf: jsURL)
        let manifestData = try Data(contentsOf: manifestURL)
        guard let manifest = try JSONSerialization.jsonObject(with: manifestData) as? [String: Any],
              let expected = manifest["sha256"] as? String,
              let manifestVersion = manifest["engineVersion"] as? Int
        else { throw FieldEngineError.badManifest("needs sha256 and engineVersion") }

        let actual = SHA256.hash(data: js).map { String(format: "%02x", $0) }.joined()
        guard actual == expected else {
            throw FieldEngineError.hashMismatch(expected: expected, actual: actual)
        }
        guard let source = String(data: js, encoding: .utf8) else {
            throw FieldEngineError.scriptFailed("bundle is not UTF-8")
        }
        return try FieldEngine(source: source, sha256: actual, bytes: js.count, manifestVersion: manifestVersion)
    }

    private init(source: String, sha256: String, bytes: Int, manifestVersion: Int) throws {
        guard let ctx = JSContext() else { throw FieldEngineError.scriptFailed("no JSContext") }
        self.context = ctx
        var captured: String?
        ctx.exceptionHandler = { _, exception in captured = exception?.toString() }
        ctx.evaluateScript(source, withSourceURL: URL(string: "gratis-field-engine.js"))
        if let captured { throw FieldEngineError.scriptFailed(captured) }

        // Placeholder (no function list yet) so every stored property is set before self is used.
        self.info = EngineInfo(engineVersion: manifestVersion, sha256: sha256, bytes: bytes, functions: [])
        let hostInfo = try self.callSync("engine.info", "{}")
        guard case .ok(let value) = hostInfo, let dict = value as? [String: Any],
              let version = dict["engineVersion"] as? Int
        else { throw FieldEngineError.badEnvelope("engine.info failed") }
        guard version == manifestVersion else {
            throw FieldEngineError.badManifest("manifest says engine \(manifestVersion), bundle says \(version)")
        }
        let functions = (dict["functions"] as? [String]) ?? []
        self.info = EngineInfo(engineVersion: version, sha256: sha256, bytes: bytes, functions: functions)
    }

    /// Call a surface function by wire name with its argument object as JSON text.
    func call(_ name: String, _ argsJson: String) async throws -> EngineResult {
        try await withCheckedThrowingContinuation { cont in
            queue.async {
                do { cont.resume(returning: try self.callSync(name, argsJson)) }
                catch { cont.resume(throwing: error) }
            }
        }
    }

    /// Same, for a caller already off the main thread (tests).
    func callBlocking(_ name: String, _ argsJson: String) throws -> EngineResult {
        try queue.sync { try callSync(name, argsJson) }
    }

    private func callSync(_ name: String, _ argsJson: String) throws -> EngineResult {
        var captured: String?
        context.exceptionHandler = { _, exception in captured = exception?.toString() }
        guard let engine = context.objectForKeyedSubscript("GratisFieldEngine"),
              let callFn = engine.objectForKeyedSubscript("call"),
              let out = callFn.call(withArguments: [name, argsJson])
        else { throw FieldEngineError.scriptFailed(captured ?? "GratisFieldEngine.call is missing") }
        if let captured { throw FieldEngineError.scriptFailed(captured) }
        guard let text = out.toString(), let data = text.data(using: .utf8),
              let env = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { throw FieldEngineError.badEnvelope("not JSON") }
        if env["ok"] as? Bool == true {
            return .ok(env["result"] ?? NSNull())
        }
        let err = env["error"] as? [String: Any]
        return .failure(code: err?["code"] as? String ?? "unknown", message: err?["message"] as? String ?? "")
    }
}

extension FieldEngine {
    /// `feature.schemaCanonical` hashed the way the web runtime and Android do: SHA-256 of the
    /// canonical text, first 16 hex characters. The rule lives in the engine, not here.
    func schemaHash(fields: JSONValue) async throws -> String {
        let args = JSONValue.object(["fields": fields]).jsonString
        switch try await call("feature.schemaCanonical", args) {
        case .ok(let value):
            guard let text = value as? String else { throw FieldEngineError.badEnvelope("schemaCanonical did not return text") }
            return SHA256.hash(data: Data(text.utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
        case .failure(let code, let message):
            throw FieldEngineError.scriptFailed("feature.schemaCanonical: \(code) \(message)")
        }
    }
}

extension FieldEngine {
    /// Any surface function with JSON in and JSON out. A failure comes back as an error carrying the engine's code.
    func callJSON(_ name: String, _ args: JSONValue) async throws -> JSONValue {
        switch try await call(name, args.jsonString) {
        case .ok(let value):
            guard JSONSerialization.isValidJSONObject(["v": value]) else { throw FieldEngineError.badEnvelope("\(name) returned a non-JSON value") }
            let data = try JSONSerialization.data(withJSONObject: ["v": value])
            return try JSONDecoder().decode([String: JSONValue].self, from: data)["v"] ?? .null
        case .failure(let code, let message):
            throw FieldEngineError.scriptFailed("\(name): \(code) \(message)")
        }
    }
}
