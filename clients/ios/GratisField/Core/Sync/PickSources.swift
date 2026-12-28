// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The layers a collection's forms choose from (pick a feature questions), kept on the phone with the collection so the
/// question works without a signal. They are read-only reference layers: their features are kept in the same table as the
/// collection's own, read with the signed-in person's access, but they are not layers of the collection, so the map, the
/// add flow and the lists never show them. Mirrors Android's `PickSources`.
enum PickSources {
    static let keyPrefix = "picksrc:"

    /// One layer kept for a question, with what a refresh needs to carry on from where the last one stopped.
    struct Source: Codable, Equatable {
        var dataLayerId: String
        var layerKey: String
        var label: String = ""
        var fieldsJson: String = "[]"
        var syncVersion: Int64?
        var syncBboxJson: String?
        var syncClipFingerprint: String?
        /// How many features the layer held when it was last read (for the size line); 0 when unknown.
        var featureCount: Int64 = 0

        /// The layer as the downloader reads and writes it. It has no row of its own in the layer table.
        func asLayer(collectionId: String) -> LayerRecord {
            LayerRecord(collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey, label: label, geometryType: nil,
                        fieldsJson: fieldsJson, schemaHash: "", editingPolicy: "all-rows", addable: false, boundFormItemId: nil,
                        syncVersion: syncVersion, syncBboxJson: syncBboxJson, syncClipFingerprint: syncClipFingerprint,
                        attachmentsEnabled: false)
        }
    }

    /// A layer wanted by a question: its item, and the sublayer (nil reads as the first drawn one).
    struct Wanted: Hashable {
        var dataLayerId: String
        var layerKey: String?
    }

    /// Reading a layer this big whole is more than a phone keeps for a pick list.
    static let largeFeatures: Int64 = 50_000

    static func key(_ collectionId: String) -> String { keyPrefix + collectionId }

    /// The pick-a-feature questions' sources in a form's `questions`, at any depth, each once.
    static func wanted(_ questions: JSONValue?) -> [Wanted] {
        var out: [Wanted] = []
        func walk(_ list: JSONValue?) {
            for q in list?.arrayValue ?? [] {
                if q["type"]?.stringValue == "pick-feature", let item = q["sourceItemId"]?.stringValue, !item.trimmingCharacters(in: .whitespaces).isEmpty {
                    let key = q["sourceLayerKey"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 }
                    let w = Wanted(dataLayerId: item, layerKey: key)
                    if !out.contains(w) { out.append(w) }
                }
                walk(q["children"])
            }
        }
        walk(questions)
        return out
    }

    static func decode(_ row: FormRecord?) -> [Source] {
        guard let text = row?.schemaJson, let data = text.data(using: .utf8) else { return [] }
        return (try? JSONDecoder().decode([Source].self, from: data)) ?? []
    }

    static func load(db: FieldDatabase, collectionId: String) async -> [Source] {
        decode(try? await db.form(id: key(collectionId)))
    }

    static func record(collectionId: String, sources: [Source], now: String) -> FormRecord {
        let text = (try? JSONEncoder().encode(sources)).flatMap { String(data: $0, encoding: .utf8) } ?? "[]"
        return FormRecord(id: key(collectionId), schemaJson: text, requiredEngineVersion: nil, cachedAt: now)
    }

    static func asLayers(collectionId: String, sources: [Source]) -> [LayerRecord] { sources.map { $0.asLayer(collectionId: collectionId) } }

    /// The collection's own layers, then the pick source layers it keeps.
    static func layersWithSources(db: FieldDatabase, collectionId: String) async -> [LayerRecord] {
        let own = (try? await db.layers(collectionId: collectionId)) ?? []
        return own + asLayers(collectionId: collectionId, sources: await load(db: db, collectionId: collectionId))
    }

    /// A layer too big to keep by default: the note on the collection offers to keep it anyway.
    struct Skipped: Codable, Equatable {
        var dataLayerId: String
        var layerKey: String
        var label: String
        var featureCount: Int64
    }

    /// What the person chose about big layers, kept per collection on this phone: `skipped` is what the last download left
    /// out (with its size, for the note), `allowed` the layers ("item:layer") they chose to keep anyway.
    struct Choices: Codable, Equatable {
        var skipped: [Skipped] = []
        var allowed: [String] = []
    }

    static func layerId(_ dataLayerId: String, _ layerKey: String) -> String { "\(dataLayerId):\(layerKey)" }

    static func choicesKey(_ collectionId: String) -> String { "picksrcmore:" + collectionId }

    static func loadChoices(db: FieldDatabase, collectionId: String) async -> Choices {
        guard let text = (try? await db.form(id: choicesKey(collectionId)))?.schemaJson, let data = text.data(using: .utf8) else { return Choices() }
        return (try? JSONDecoder().decode(Choices.self, from: data)) ?? Choices()
    }

    static func saveChoices(db: FieldDatabase, collectionId: String, choices: Choices, now: String) async throws {
        let text = (try? JSONEncoder().encode(choices)).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
        try await db.upsert(FormRecord(id: choicesKey(collectionId), schemaJson: text, requiredEngineVersion: nil, cachedAt: now))
    }

    /// About how much a layer of `features` takes on the phone, in megabytes (a feature with its place is about 2 KB).
    static func approxMegabytes(_ features: Int64) -> Int64 { max(1, features * 2 / 1024) }
}
