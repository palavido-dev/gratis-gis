// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// The spike screen. It proves one thing: the same engine bundle the Android
/// app runs answers a real call on an iPhone. It loads the bundle, verifies
/// its hash, lists what it reports, and validates a tiny form with one
/// required question left blank, so the answer should be a violation.
struct ContentView: View {
    @State private var lines: [String] = ["Loading engine..."]
    @State private var ok: Bool?

    private let sampleForm = """
    {"schemaVersion":1,"id":"spike","title":"Spike","questions":[
      {"id":"site","type":"text","label":"Site","required":true}
    ]}
    """

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                        Text(line).font(.callout.monospaced())
                    }
                } footer: {
                    Text("Spike build. Not the field app yet.")
                }
                if let ok {
                    Section {
                        Label(ok ? "Engine works" : "Engine failed",
                              systemImage: ok ? "checkmark.circle.fill" : "xmark.octagon.fill")
                            .foregroundStyle(ok ? .green : .red)
                    }
                }
            }
            .navigationTitle("GratisGIS Field")
        }
        .task { await run() }
    }

    @MainActor
    private func run() async {
        do {
            let engine = try FieldEngine.load()
            var out = [
                "engine version: \(engine.info.engineVersion)",
                "bundle: \(engine.info.bytes) bytes",
                "sha256: \(engine.info.sha256.prefix(16))...",
                "functions: \(engine.info.functions.count)",
            ]
            let args = "{\"form\":\(sampleForm),\"response\":{}}"
            switch try await engine.call("form.validate", args) {
            case .ok(let value):
                let errors = ((value as? [String: Any])?["errors"] as? [[String: Any]]) ?? []
                out.append("form.validate: \(errors.count) violation(s)")
                for e in errors { out.append("  - \(e["message"] as? String ?? "?")") }
                ok = !errors.isEmpty
            case .failure(let code, let message):
                out.append("form.validate failed: \(code) \(message)")
                ok = false
            }
            lines = out
        } catch {
            lines = ["\(error)"]
            ok = false
        }
    }
}
