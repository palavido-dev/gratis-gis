// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Visible, required and read-only for one question occurrence.
struct QuestionState: Equatable {
    var path: String
    var id: String
    var visible: Bool
    var required: Bool
    var readOnly: Bool
}

/// One validation message, keyed by the question path it belongs to.
struct ValidationIssue: Equatable {
    var path: String
    var message: String
}

struct FormEngineError: Error, LocalizedError, Equatable {
    var message: String
    var errorDescription: String? { message }
}

/// The four engine calls a form makes. Everything the form shows or saves is the answer to one of these;
/// nothing in the forms code decides visibility, requiredness, calculations or validity itself.
protocol FormEngine {
    func state(form: JSONObject, response: JSONObject) async throws -> [QuestionState]
    func applyCalculations(form: JSONObject, response: JSONObject) async throws -> JSONObject
    func validate(form: JSONObject, response: JSONObject) async throws -> [ValidationIssue]
    func pruneHidden(form: JSONObject, response: JSONObject) async throws -> JSONObject
    /// The engine version this build carries.
    var engineVersion: Int { get }
    /// The engine version the form needs (`form.requirement`), or nil when the engine cannot tell.
    func requirement(form: JSONObject) async -> Int?
}

/// `FormEngine` over the JavaScriptCore-hosted bundle.
struct FieldEngineFormEngine: FormEngine {
    let engine: FieldEngine

    private func call(_ name: String, _ form: JSONObject, _ response: JSONObject) async throws -> JSONValue {
        let args: JSONValue = .object(["form": .object(form), "response": .object(response)])
        do {
            return try await engine.callJSON(name, args)
        } catch {
            throw FormEngineError(message: "\(error)")
        }
    }

    func state(form: JSONObject, response: JSONObject) async throws -> [QuestionState] {
        guard case .object(let result) = try await call("form.state", form, response), case .array(let questions)? = result["questions"] else {
            throw FormEngineError(message: "form.state returned no questions")
        }
        var out: [QuestionState] = []
        for el in questions {
            guard case .object(let o) = el, let id = o["id"]?.stringValue else { continue }
            out.append(QuestionState(path: o["path"]?.stringValue ?? id, id: id, visible: Self.bool(o["visible"]),
                                     required: Self.bool(o["required"]), readOnly: Self.bool(o["readOnly"])))
        }
        return out
    }

    func applyCalculations(form: JSONObject, response: JSONObject) async throws -> JSONObject {
        guard case .object(let o) = try await call("form.applyCalculations", form, response) else {
            throw FormEngineError(message: "form.applyCalculations returned a non-object")
        }
        return o
    }

    func validate(form: JSONObject, response: JSONObject) async throws -> [ValidationIssue] {
        guard case .object(let result) = try await call("form.validate", form, response), case .array(let errors)? = result["errors"] else { return [] }
        var out: [ValidationIssue] = []
        for el in errors {
            guard case .object(let o) = el, let path = o["questionId"]?.stringValue else { continue }
            out.append(ValidationIssue(path: path, message: o["message"]?.stringValue ?? ""))
        }
        return out
    }

    func pruneHidden(form: JSONObject, response: JSONObject) async throws -> JSONObject {
        guard case .object(let o) = try await call("form.pruneHidden", form, response) else {
            throw FormEngineError(message: "form.pruneHidden returned a non-object")
        }
        return o
    }

    var engineVersion: Int { engine.info.engineVersion }

    func requirement(form: JSONObject) async -> Int? {
        let args: JSONValue = .object(["form": .object(form)])
        guard case .object(let o)? = try? await engine.callJSON("form.requirement", args),
              case .number(let n)? = o["version"] else { return nil }
        return Int(n)
    }

    private static func bool(_ v: JSONValue?) -> Bool {
        if case .bool(let b)? = v { return b }
        return false
    }
}
