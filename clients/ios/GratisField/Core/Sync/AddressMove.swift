// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// What `PortalClient.checkFieldAccess` found.
enum FieldAccessCheck: Equatable {
    case answered(CollectionFieldAccess)
    /// The portal answered that this account has no access to the collection, or that it is not there.
    case refused
    /// Nothing usable came back, so nothing is known.
    case noAnswer
}

extension PortalClient {
    /// `fieldAccess` for a decision: tells apart an answer, the portal refusing this account (or not knowing the collection) and
    /// no answer at all (no connection, a server fault, an expired session).
    func checkFieldAccess(collectionId: String) async -> FieldAccessCheck {
        do {
            let access: CollectionFieldAccess = try await get("items/\(Self.pathSegment(collectionId))/field-access")
            return .answered(access)
        } catch let error as PortalError {
            switch error {
            case .notFound: return .refused
            case .auth(let status, _, _): return status == 403 ? .refused : .noAnswer
            default: return .noAnswer
            }
        } catch {
            return .noAnswer
        }
    }
}

/// Unsent work is filed under the portal address it was made on. When the same portal later answers at another address, the
/// work stays on the phone but is hidden and cannot send. This finds it and, only when the person agrees and the new address
/// has shown it knows the collection and lets this account do what the work needs, files it under the new address.
///
/// Never automatic: the same sign-in server can sit behind several organizations, so being the same person says nothing about
/// where work belongs. Same rules as Android's `AddressMove`.
enum AddressMove {
    /// `form` rows that remember "keep it where it is" for work filed under an old address.
    static let keptRoot = "address-kept/"

    /// What one collection's waiting work needs the portal to allow.
    struct Needs: Equatable {
        var writes: [QueuedNeed]
        var anyWrite: Bool
    }

    /// Collections that passed, to move from `from` to `to`. `access` is what the new address answered for each.
    struct Offer: Equatable {
        let userId: String
        let from: String
        let to: String
        let collectionIds: [String]
        let items: Int
        let access: [String: CollectionFieldAccess]
    }

    enum Found: Equatable {
        case noWork
        /// Something may be filed elsewhere but the new address could not be asked (no connection, a fault). Look again later.
        case unverified
        case ask(Offer)
    }

    /// Whether this offer was made for `scope`: the person it is for, on the address it would send to.
    static func isFor(_ offer: Offer, _ scope: AccountScope?) -> Bool {
        guard let scope else { return false }
        return scope.userId == offer.userId && scope.portal == offer.to
    }

    /// Work left filed under `from` because the person chose to keep it there.
    struct Waiting: Equatable {
        let from: String
        let items: Int
    }

    /// Whether `access` lets this account do everything in `needs`. A layer the new address does not list fails it.
    static func permits(_ access: CollectionFieldAccess, _ needs: Needs) -> Bool {
        for need in needs.writes {
            guard let entry = access.entry(dataLayerId: need.dataLayerId, layerKey: need.layerKey) else { return false }
            let ok: Bool
            switch need.op {
            case "insert": ok = entry.canAdd
            case "update": ok = entry.canEdit
            case "delete": ok = entry.canDelete
            default: ok = false
            }
            if !ok { return false }
        }
        if needs.anyWrite, !access.layers.contains(where: { $0.canAdd || $0.canEdit }) { return false }
        return true
    }

    /// The collection and old address of every kept edit of `userId` that is not filed under `portal`.
    static func keptEditPairs(_ keys: [String], userId: String, portal: String) -> [FiledElsewhere] {
        var seen = Set<FiledElsewhere>()
        var out: [FiledElsewhere] = []
        for key in keys {
            guard key.hasPrefix("editdraft/") else { continue }
            let rest = String(key.dropFirst("editdraft/".count))
            guard let at = rest.range(of: "/\(userId)/"), at.lowerBound > rest.startIndex else { continue }
            let from = String(rest[rest.startIndex..<at.lowerBound])
            let collectionId = String(rest[at.upperBound...].prefix { $0 != "/" })
            let pair = FiledElsewhere(collectionId: collectionId, portal: from)
            if collectionId.isEmpty || from == portal || seen.contains(pair) { continue }
            seen.insert(pair)
            out.append(pair)
        }
        return out
    }

    private static func keptPrefix(_ scope: AccountScope) -> String { "\(keptRoot)\(scope.userId)/\(scope.portal)|" }

    static func keptOld(db: FieldDatabase, scope: AccountScope) async -> Set<String> {
        let prefix = keptPrefix(scope)
        let rows = (try? await db.forms(withPrefix: prefix)) ?? []
        return Set(rows.map { String($0.id.dropFirst(prefix.count)) })
    }

    /// Remember that the person chose to leave work filed under `from`, so they are not asked again at each sign-in.
    static func keep(db: FieldDatabase, scope: AccountScope, from: String) async {
        try? await db.upsert(FormRecord(id: keptPrefix(scope) + from, schemaJson: "1", requiredEngineVersion: nil,
                                        cachedAt: SubmissionRecord.stamp(Date())))
    }

    private static func keptEditCount(db: FieldDatabase, scope: AccountScope, from: String, collectionId: String) async -> Int {
        let prefix = EditDraft.prefix(scope: AccountScope(userId: scope.userId, portal: from), collectionId: collectionId)
        return ((try? await db.forms(withPrefix: prefix)) ?? []).count
    }

    private static func needs(db: FieldDatabase, scope: AccountScope, from: String, collectionId: String) async -> Needs {
        let writes = (try? await db.queuedNeeds(userId: scope.userId, from: from, collectionId: collectionId)) ?? []
        let other = (try? await db.draftsAndPhotos(userId: scope.userId, from: from, collectionId: collectionId)) ?? 0
        let kept = await keptEditCount(db: db, scope: scope, from: from, collectionId: collectionId)
        return Needs(writes: writes, anyWrite: other > 0 || kept > 0)
    }

    private static func items(db: FieldDatabase, scope: AccountScope, from: String, collectionId: String) async -> Int {
        let writes = (try? await db.queuedNeeds(userId: scope.userId, from: from, collectionId: collectionId))?.count ?? 0
        let other = (try? await db.draftsAndPhotos(userId: scope.userId, from: from, collectionId: collectionId)) ?? 0
        return writes + other + (await keptEditCount(db: db, scope: scope, from: from, collectionId: collectionId))
    }

    /// Where a kept edit would be filed under `scope`'s address: the same record, this person, the current portal. Nil for a key that
    /// is not this person's or already is under the current address.
    static func counterpart(of key: String, scope: AccountScope) -> String? {
        guard key.hasPrefix("editdraft/") else { return nil }
        let rest = String(key.dropFirst("editdraft/".count))
        guard let at = rest.range(of: "/\(scope.userId)/"), at.lowerBound > rest.startIndex,
              String(rest[rest.startIndex..<at.lowerBound]) != scope.portal else { return nil }
        return EditDraft.prefix(scope: scope) + String(rest[at.upperBound...])
    }

    /// The address and number of records that have another version of their kept edit filed under an earlier address.
    struct OtherVersions: Equatable {
        let from: String
        let records: Int
    }

    static func otherVersions(db: FieldDatabase, scope: AccountScope) async -> OtherVersions? {
        let keys = (try? await db.keptEditKeys()) ?? []
        var froms: [String] = []
        for key in keys where key.hasPrefix("editdraft/") {
            let rest = String(key.dropFirst("editdraft/".count))
            guard let at = rest.range(of: "/\(scope.userId)/"), at.lowerBound > rest.startIndex else { continue }
            let from = String(rest[rest.startIndex..<at.lowerBound])
            if from != scope.portal, !froms.contains(from) { froms.append(from) }
        }
        for from in froms {
            let count = ((try? await db.otherVersions(userId: scope.userId, from: from, to: scope.portal)) ?? []).count
            if count > 0 { return OtherVersions(from: from, records: count) }
        }
        return nil
    }

    /// Trade the versions, so the person can open the other one. Trading again undoes it; nothing is deleted.
    /// What a switch did: records traded, and records left alone because an edit screen has them open.
    struct Switched: Equatable {
        let swapped: Int
        let open: Int
    }

    /// A record whose edit is open on a screen (`open`) is skipped, since that screen would save over whichever version it finds.
    static func switchVersions(db: FieldDatabase, scope: AccountScope, from: String, open: Set<String> = [], now: Date = Date()) async -> Switched {
        let all = ((try? await db.otherVersions(userId: scope.userId, from: from, to: scope.portal)) ?? []).count
        let swapped = (try? await db.swapOtherVersions(userId: scope.userId, from: from, to: scope.portal,
                                                       at: ISO8601DateFormatter().string(from: now), open: open)) ?? 0
        return Switched(swapped: swapped, open: all - swapped)
    }

    private static func filed(db: FieldDatabase, scope: AccountScope) async -> [FiledElsewhere] {
        let rows = (try? await db.filedElsewhere(userId: scope.userId, portal: scope.portal)) ?? []
        // A kept edit whose record already has one under the current address is another version, not work to move: it stays put.
        var keys: [String] = []
        for key in (try? await db.keptEditKeys()) ?? [] {
            if let other = counterpart(of: key, scope: scope), (try? await db.keptEdit(id: other)) != nil { continue }
            keys.append(key)
        }
        var seen = Set<FiledElsewhere>()
        return (rows + keptEditPairs(keys, userId: scope.userId, portal: scope.portal)).filter { seen.insert($0).inserted }
    }

    /// Looks for work of this account filed under another address and asks the new address (`check`) about each collection.
    /// Only collections it answers for, and that let this account do what the work needs, can be offered. A refusal hides the
    /// collection as before; no answer changes nothing. `includeKept` looks again at work the person chose to leave.
    static func find(db: FieldDatabase, scope: AccountScope, includeKept: Bool = false,
                     now: () -> Date = Date.init, check: (String) async -> FieldAccessCheck) async -> Found {
        let kept = includeKept ? Set<String>() : await keptOld(db: db, scope: scope)
        let all = await filed(db: db, scope: scope).filter { !kept.contains($0.portal) }
        var order: [String] = []
        var groups: [String: [FiledElsewhere]] = [:]
        for pair in all {
            if groups[pair.portal] == nil { order.append(pair.portal) }
            groups[pair.portal, default: []].append(pair)
        }
        var unverified = false
        for from in order {
            var passed: [String] = []
            var access: [String: CollectionFieldAccess] = [:]
            var count = 0
            for pair in groups[from] ?? [] {
                // A write being sent now may already have reached the old address: leave this collection for the next look.
                if (try? await db.isSending(userId: scope.userId, from: from, collectionId: pair.collectionId, nowMs: now().timeIntervalSince1970 * 1000)) ?? true {
                    unverified = true
                    continue
                }
                switch await check(pair.collectionId) {
                case .answered(let answer):
                    if permits(answer, await needs(db: db, scope: scope, from: from, collectionId: pair.collectionId)) {
                        passed.append(pair.collectionId)
                        access[pair.collectionId] = answer
                        count += await items(db: db, scope: scope, from: from, collectionId: pair.collectionId)
                    }
                case .refused: break
                case .noAnswer: unverified = true
                }
            }
            if !passed.isEmpty { return .ask(Offer(userId: scope.userId, from: from, to: scope.portal, collectionIds: passed, items: count, access: access)) }
        }
        return unverified ? .unverified : .noWork
    }

    /// Files the offered collections' work under the new address, keeping every id. Safe to repeat. Does nothing unless `scope` is
    /// the person and address the offer was made for, so one person's answers never land in another's cache.
    static func apply(db: FieldDatabase, scope: AccountScope, offer: Offer, now: () -> Date = Date.init) async {
        guard isFor(offer, scope) else { return }
        let old = AccountScope(userId: scope.userId, portal: offer.from)
        for id in offer.collectionIds {
            // A write that started sending since the question was asked keeps its collection where it is until the next look.
            guard (try? await db.moveWork(userId: scope.userId, from: offer.from, to: offer.to, collectionId: id,
                                          nowMs: now().timeIntervalSince1970 * 1000)) == true else { continue }
            // A recording still waiting to be kept was made for the old address: its note follows the work.
            VideoPending.moveRecordings(userId: scope.userId, from: offer.from, to: offer.to, collectionId: id)
            if let access = offer.access[id] {
                try? await db.upsert(FormRecord(id: CollectionFieldAccess.key(id, scope: scope), schemaJson: access.encoded,
                                                requiredEngineVersion: nil, cachedAt: SubmissionRecord.stamp(Date())))
            }
            try? await db.deleteForm(id: CollectionFieldAccess.key(id, scope: old))
        }
    }

    /// What the person chose to leave under an old address and that is still there, for a quiet line in the Outbox.
    static func waiting(db: FieldDatabase, scope: AccountScope) async -> Waiting? {
        let kept = await keptOld(db: db, scope: scope)
        if kept.isEmpty { return nil }
        let mine = await filed(db: db, scope: scope).filter { kept.contains($0.portal) }
        guard let from = mine.first?.portal else { return nil }
        var total = 0
        for pair in mine where pair.portal == from {
            total += await items(db: db, scope: scope, from: from, collectionId: pair.collectionId)
        }
        return Waiting(from: from, items: total)
    }
}
