// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import GRDB

/// `[west, south, east, north]` in degrees.
typealias Box = [Double]

extension JSONValue {
    var arrayValue: [JSONValue]? { if case .array(let a) = self { return a } else { return nil } }
    var boolValue: Bool? { if case .bool(let b) = self { return b } else { return nil } }
    var doubleValue: Double? { if case .number(let n) = self { return n } else { return nil } }
    var intValue: Int? {
        guard let n = doubleValue, n.isFinite, n == n.rounded(), abs(n) < 9e15 else { return nil }
        return Int(n)
    }
}

/// The small decisions inside the downloader, kept pure so they can be tested
/// without a database or a network. Mirrors Android's OfflineDownloadRules.kt.
enum DownloadRules {
    /// A layer with more features than this is cached only inside the collection's
    /// offline areas on a full pull. Under it the whole layer is cached, so a
    /// collector can still open features outside the areas.
    static let limitToAreasAbove: Int64 = 50_000

    /// The smallest box holding every offline area's bbox in the collection's
    /// `data.offlineAreas`, or nil when it declares none. One box, not one per
    /// area: a delta cursor is good for exactly one box.
    static func offlineAreaEnvelope(_ collectionData: JSONValue?) -> Box? {
        guard let areas = collectionData?["offlineAreas"]?.arrayValue else { return nil }
        var out: Box?
        for area in areas {
            guard let box = parseBox(area["bbox"]) else { continue }
            out = union(out, box)
        }
        return out
    }

    /// The box a full pull of a layer with `featureCount` features is limited to:
    /// the area envelope when the layer is over the limit, else nil (the whole
    /// layer). An unknown count is not limited.
    static func fullPullBox(featureCount: Int64?, envelope: Box?) -> Box? {
        guard let featureCount, featureCount > limitToAreasAbove else { return nil }
        return envelope
    }

    /// The box a layer's features are pulled for. A table has no place, so it comes whole. A layer whose count is
    /// unknown keeps the box the cache already has. A layer over `limitToAreasAbove` is pulled inside the union of the
    /// owner's areas, the box the person chose on the phone (`clip`) and what the cache holds (`have`). Anything smaller comes whole, because a clip would save nothing. Mirrors Android's `wantBox`.
    static func wantBox(hasGeometry: Bool, featureCount: Int64?, have: Box?, envelope: Box?, clip: Box?) -> Box? {
        guard hasGeometry else { return nil }
        guard let featureCount else { return have }
        guard featureCount > limitToAreasAbove else { return nil }
        var wanted: Box?
        for box in [envelope, clip].compactMap({ $0 }) { wanted = union(wanted, box) }
        guard let have else { return wanted }
        guard let wanted else { return have }
        // One box, because a delta cursor is good for exactly one box. Two areas far apart make a box over
        // everything between them, which keeps both areas' records on the phone.
        return union(wanted, have)
    }

    static func encodeBox(_ box: Box?) -> String? {
        box.map { JSONValue.array($0.map { .number($0) }).jsonString }
    }

    /// True when a delta may not be trusted: the fingerprint the server sent is not the one stored with the
    /// layer. Neither side has one for a layer that is not a table under an area-limited share.
    static func clipChanged(storedFingerprint: String?, serverFingerprint: String?) -> Bool {
        storedFingerprint != serverFingerprint
    }

    /// For a layer read by the person's own access (a pick source): true when a delta may not be trusted because what the person
    /// may read could have narrowed. A delta only reports changed rows, so a row that left their reach never comes back as a
    /// delete; the server's access fingerprint says so. A server that sends none cannot say, so the layer is read whole.
    static func accessChanged(storedFingerprint: String?, serverFingerprint: String?) -> Bool {
        guard let serverFingerprint else { return true }
        return serverFingerprint != storedFingerprint
    }

    /// True only for the portal's own refusal of a layer read: `layer_not_readable` (this person may no longer read it) or
    /// `layer_not_found` (it is gone; carried on `.notFound`, as on Android).
    /// The status alone is not enough: a proxy or firewall in front of the portal can answer 403 or 404 with its own page,
    /// and a suspended or read-only organization answers 403 with its own code. Those, an older portal that sends no code,
    /// a 401 and any network or server failure keep the copy.
    static func noLongerReadable(_ error: Error) -> Bool {
        switch error as? PortalError {
        case .auth(_, _, let code)?: return code == "layer_not_readable"
        case .notFound(_, let code)?: return code == "layer_not_found"
        default: return false
        }
    }

    /// Whether this portal's layer reads carry the refusal codes above (portal 2.7.0 and later). Against an older one, or
    /// a version the phone cannot read, the codes can never come, so nothing is judged by them.
    static func sendsLayerCodes(_ portalVersion: String?) -> Bool {
        guard let trimmed = portalVersion?.trimmingCharacters(in: .whitespaces) else { return false }
        let body = trimmed.hasPrefix("v") ? String(trimmed.dropFirst()) : trimmed
        let parts = body.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count >= 3, let major = Int(parts[0]), let minor = Int(parts[1]), parts[2].first?.isNumber == true else { return false }
        return major > 2 || (major == 2 && minor >= 7)
    }

    /// Whether a failed lookup of a data layer's item drops the layer. A portal that sends the codes drops it only on its
    /// own coded answer (a plain 404 can come from a proxy); the layer's read answers it again, with the code, if it is
    /// really gone. A portal that does not send them never will, so a 404 there still drops it, as it always did.
    static func itemLookupDropsLayer(_ error: Error, portalSendsLayerCodes: Bool) -> Bool {
        if noLongerReadable(error) { return true }
        if !portalSendsLayerCodes, case PortalError.notFound? = error as? PortalError { return true }
        return false
    }

    static func decodeBox(_ text: String?) -> Box? {
        guard let text, let v = JSONValue.parse(text) else { return nil }
        return parseBox(v)
    }

    /// The `cachedAt` a full pull stamps on its rows. It must differ from `runStamp`
    /// so the stale sweep after the pull can tell old rows from new.
    static func fullPullStamp(now: Date, runStamp: String) -> String {
        let text = stamp(now)
        return text != runStamp ? text : stamp(now.addingTimeInterval(0.001))
    }

    /// Layers that still have cached features but are no longer among the collection's layers.
    static func layersToPrune(cached: [LayerRef], current: [LayerRecord]) -> [LayerRef] {
        let keep = Set(current.map { LayerRef(dataLayerId: $0.dataLayerId, layerKey: $0.layerKey) })
        return cached.filter { !keep.contains($0) }
    }

    /// ISO 8601 with milliseconds and a Z, which SQLite's julianday() reads.
    static func stamp(_ date: Date) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.string(from: date)
    }

    /// Same FNV-1a fallback key as offline-download.ts `stableId`, for a feature with no id.
    static func stableId(_ feature: JSONValue) -> String {
        let text = "{\"geometry\":\(feature["geometry"]?.jsonString ?? "null"),\"properties\":\(feature["properties"]?.jsonString ?? "null")}"
        var h: UInt64 = 0x811c9dc5
        for unit in text.utf16 {
            h ^= UInt64(unit)
            h = (h &+ ((h << 1) &+ (h << 4) &+ (h << 7) &+ (h << 8) &+ (h << 24))) & 0xffff_ffff
        }
        let hex = String(h, radix: 16)
        return "synth:" + String(repeating: "0", count: max(0, 8 - hex.count)) + hex
    }

    private static func parseBox(_ v: JSONValue?) -> Box? {
        guard let arr = v?.arrayValue, arr.count == 4 else { return nil }
        var nums: [Double] = []
        for item in arr {
            guard let n = item.doubleValue, n.isFinite else { return nil }
            nums.append(n)
        }
        guard nums[0] <= nums[2], nums[1] <= nums[3] else { return nil }
        return nums
    }

    private static func union(_ a: Box?, _ b: Box) -> Box {
        guard let a else { return b }
        return [min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3])]
    }
}

/// A layer that has cached features: the pair the feature table keys on.
struct LayerRef: Hashable {
    let dataLayerId: String
    let layerKey: String
}

/// Which pick lists a collection's forms need on the device. A layer's field points
/// at one with `domain: { type: "coded-value-ref", pickListItemId }`, and a
/// hand-built form's select question carries `pickListId`.
enum PickListRefs {
    /// The key older builds kept a pick list under, the same for everyone who used the phone. Only `migrate` reads it.
    static let keyPrefix = "picklist:"

    /// The `form` table key a pick list is kept under: apart for each portal and each signed-in person.
    static func key(_ scope: AccountScope, _ pickListId: String) -> String { prefix(scope) + pickListId }

    /// The start of every key one person on one portal keeps pick lists under. Android `PickListRefs.prefix`.
    static func prefix(_ scope: AccountScope) -> String { "plist/\(scope.portal)/\(scope.userId)/" }

    /// The pick lists a downloaded collection's layers or bound form name, for the caller to read before it removes the
    /// collection. Empty when they cannot be read all the way through (so nothing is then dropped for it). Android
    /// `PickListRefs.namedBy`.
    static func namedBy(collectionId: String, db: FieldDatabase) async -> Set<String> {
        Set((try? await db.strictPickListIds(collectionId: collectionId)) ?? [])
    }

    struct Unreadable: Error {}

    /// A collection's pick lists, read inside a database write or read: a layer's fields or a bound form that is missing
    /// or does not parse is an error and not an empty answer. Android `PickListRefs.strictIdsOf`.
    static func strictIds(_ db: Database, collectionId: String) throws -> [String] {
        var ids: [String] = []
        for layer in try LayerRecord.filter(Column("collectionId") == collectionId).fetchAll(db) {
            guard case .array? = JSONValue.parse(layer.fieldsJson) else { throw Unreadable() }
            ids += fromFields(layer.fieldsJson)
            guard let formId = layer.boundFormItemId else { continue }
            guard let row = try FormRecord.fetchOne(db, key: formId), case .object(let schema)? = JSONValue.parse(row.schemaJson) else { throw Unreadable() }
            ids += fromQuestions(schema["questions"])
        }
        return ids
    }

    /// Delete the pick lists `scope` keeps that nothing the person holds still names: no collection they own, no
    /// collection that an unsent record or an open draft of theirs belongs to, and no form a draft of theirs is on (a draft
    /// started on the live map has no layers to read). With `only`, just those among them (the ones a collection that was
    /// just removed named). Another person's lists are never read or deleted. The reads and the deletes are one write, so
    /// a download that saves a list lands either before it (and its collection is seen using it) or after it (and the list
    /// is saved again); anything unreadable stops the sweep with nothing deleted. Returns false when it was stopped.
    /// Android `PickListRefs.dropUnused`.
    @discardableResult
    static func dropUnused(db: FieldDatabase, scope: AccountScope, only: Set<String>? = nil) async -> Bool {
        do {
            try await db.dropPickLists(scope: scope, only: only)
            return true
        } catch {
            return false
        }
    }

    /// The questions of forms already read (a form is parsed once, however many layers it is bound to).
    private struct FormQuestions {
        var byForm: [String: JSONValue] = [:]
        var tried: Set<String> = []
    }

    /// Every pick list a downloaded collection's layers or bound form name.
    private static func idsOf(_ collectionId: String, db: FieldDatabase, forms: inout FormQuestions) async throws -> [String] {
        var ids: [String] = []
        for layer in try await db.layers(collectionId: collectionId) {
            ids += fromFields(layer.fieldsJson)
            guard let formId = layer.boundFormItemId else { continue }
            if !forms.tried.contains(formId) {
                forms.tried.insert(formId)
                if let row = try await db.form(id: formId), case .object(let schema)? = JSONValue.parse(row.schemaJson), let qs = schema["questions"] {
                    forms.byForm[formId] = qs
                }
            }
            ids += fromQuestions(forms.byForm[formId])
        }
        return ids
    }

    /// Give the pick lists older builds kept under one shared key to the people who downloaded the collections that use
    /// them, then drop the shared copies, all in one transaction so a failure (a full disk) leaves the old lists as they
    /// were. A list a collection's layers or bound form name goes to that collection's owner on that portal; a collection
    /// nobody owns gets none (it reads as not downloaded anyway), and the list is asked for again when the form opens with a
    /// signal. Safe to run again. Returns true when nothing is left under the shared keys. Android `PickListRefs.migrate`.
    static func migrate(db: FieldDatabase) async -> Bool {
        do {
            let old = try await db.forms(idPrefix: keyPrefix)
            if old.isEmpty { return true }
            var byId: [String: FormRecord] = [:]
            for row in old { byId[String(row.id.dropFirst(keyPrefix.count))] = row }
            var parsed = FormQuestions()
            var copies: [FormRecord] = []
            for collection in try await db.allCollections() {
                guard let owner = collection.ownerUserId, let portal = collection.portal else { continue }
                let scope = AccountScope(userId: owner, portal: portal)
                for id in try await idsOf(collection.id, db: db, forms: &parsed) {
                    guard var row = byId[id] else { continue }
                    row.id = key(scope, id)
                    copies.append(row)
                }
            }
            // A list the person already has under their own key is newer than the shared copy: it is kept.
            try await db.replaceForms(writing: copies, deleting: old.map(\.id), keepingExisting: true)
            return true
        } catch {
            return false
        }
    }

    /// Whether the move from the shared keys has succeeded. A read waits for it, but not for ever: after `seconds` it
    /// counts as not done, and the read falls back to the shared list (for an owner only). Android `PickListSchemas.moved`.
    static func moveDone(_ db: FieldDatabase, seconds: Double = 5) async -> Bool {
        guard let move = db.pickListsMigrated else { return true }
        return await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
            let once = Once(continuation)
            Task { once.resume(await move.value) }
            Task {
                try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
                once.resume(false)
            }
        }
    }

    /// Resumes a continuation the first time it is asked to, and never again.
    private final class Once: @unchecked Sendable {
        private let lock = NSLock()
        private var continuation: CheckedContinuation<Bool, Never>?
        init(_ continuation: CheckedContinuation<Bool, Never>) { self.continuation = continuation }
        func resume(_ value: Bool) {
            lock.lock()
            let c = continuation
            continuation = nil
            lock.unlock()
            c?.resume(returning: value)
        }
    }

    /// The pick list `id` as `scope` holds it. It waits for the move from the shared keys; when that has not succeeded the
    /// shared copy is used, but only for a person who owns a downloaded collection that names the list, so nobody reads a
    /// list another person's collection brought. Android `PickListRefs.read`.
    /// `migrated` is `moveDone` asked once for the form, so a form with many lists waits at most once.
    static func read(db: FieldDatabase, scope: AccountScope, id: String, migrated: Bool,
                     betweenReads: () async -> Void = {}) async -> FormRecord? {
        if let row = try? await db.form(id: key(scope, id)) { return row }
        if migrated { return nil }
        await betweenReads()
        // The move may have committed between the two reads: the shared copy is then gone and the person's own is there.
        guard let shared = try? await db.form(id: keyPrefix + id) else { return try? await db.form(id: key(scope, id)) }
        var parsed = FormQuestions()
        for collection in (try? await db.allCollections()) ?? [] where scope.ownsCollection(collection) {
            if let ids = try? await idsOf(collection.id, db: db, forms: &parsed), ids.contains(id) { return shared }
        }
        return nil
    }

    /// Pick lists named by the layer's fields (the cached `fieldsJson` array).
    static func fromFields(_ fieldsJson: String) -> [String] {
        guard let fields = JSONValue.parse(fieldsJson)?.arrayValue else { return [] }
        return fields.compactMap { f in
            guard let domain = f["domain"], domain["type"]?.stringValue == "coded-value-ref" else { return nil }
            return domain["pickListItemId"]?.stringValue
        }
    }

    /// What the portal answered for a pick list item: its type and its data.
    struct Fetched {
        let type: String
        let data: JSONValue?
        init(type: String, data: JSONValue?) { self.type = type; self.data = data }
    }

    /// True only for a pick list item with at least one choice. An emptied list, or an id that now names another kind
    /// of item, must not be kept as a good list: it would never be asked for again and the question would stay empty.
    /// Android `PickListRefs.usable`.
    static func usable(_ fetched: Fetched?) -> Bool {
        guard let fetched, fetched.type == "pick_list", case .array(let entries)? = fetched.data?["entries"] else { return false }
        return entries.contains { $0["code"]?.stringValue != nil }
    }

    /// Fetch the lists a form needs that the phone does not hold, all at once and under one cap of `timeout` seconds for
    /// the lot, so a weak signal holds the form up for four seconds and not four per list. Skipped when `online` says
    /// the phone is offline. A list that cannot be had now (no signal, no access, deleted, empty, not a pick list) is
    /// left missing: the form opens without it and says so. Returns how many were fetched and kept. Android
    /// `PickListRefs.healMissing`.
    @discardableResult
    static func healMissing(ids: Set<String>, have: (String) async -> Bool, fetch: @escaping (String) async -> Fetched?,
                            store: (String, JSONValue) async -> Void, timeout: TimeInterval = 4,
                            online: () async -> Bool = { true }) async -> Int {
        if !(await online()) { return 0 }
        var wanted: [String] = []
        for id in ids.sorted() where !(await have(id)) { wanted.append(id) }
        if wanted.isEmpty { return 0 }
        var healed = 0
        await withTaskGroup(of: (String, Fetched?)?.self) { group in
            for id in wanted { group.addTask { (id, await fetch(id)) } }
            // The one cap: when this child finishes first, what has not answered is cancelled and left missing.
            group.addTask { try? await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000)); return nil }
            while let next = await group.next() {
                guard let (id, fetched) = next else { group.cancelAll(); break }
                if usable(fetched), let data = fetched?.data {
                    await store(id, data)
                    healed += 1
                }
            }
        }
        return healed
    }

    /// Pick lists named by a form's questions, groups included.
    static func fromQuestions(_ questions: JSONValue?) -> [String] {
        var out: [String] = []
        func walk(_ el: JSONValue?) {
            for q in el?.arrayValue ?? [] {
                if let id = q["pickListId"]?.stringValue { out.append(id) }
                walk(q["children"])
            }
        }
        walk(questions)
        return out
    }
}
