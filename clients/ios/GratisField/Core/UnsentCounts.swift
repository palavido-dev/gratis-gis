// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import GRDB

/// How much of this account's work is still on the phone: the numbers behind the map header's "Sync N" and
/// "N refused" chips and a collection's "N edits to send" chip (Android `OutboxSummary` and `CollectionOutbox`).
struct UnsentCounts: Equatable {
    /// Waiting for a send or being sent now.
    var waiting = 0
    /// Failed or refused: a person has to look.
    var refused = 0

    var total: Int { waiting + refused }

    /// Every collection's counts, from the account's queued rows.
    static func byCollection(_ rows: [QueueRecord]) -> [String: UnsentCounts] {
        var out: [String: UnsentCounts] = [:]
        for row in rows {
            var counts = out[row.collectionId] ?? UnsentCounts()
            switch OutboxStatus(row.syncStatus) {
            case .waiting, .sending: counts.waiting += 1
            case .failed, .needsYou: counts.refused += 1
            }
            out[row.collectionId] = counts
        }
        return out
    }

    /// All collections together, for the map header.
    static func sum(_ by: [String: UnsentCounts]) -> UnsentCounts {
        var out = UnsentCounts()
        for counts in by.values {
            out.waiting += counts.waiting
            out.refused += counts.refused
        }
        return out
    }

    /// What sign-out and Account call "edits still to send": this account's queue rows, plus one for each record that is
    /// already on the portal but still has photos or files waiting (record-first sending deletes the queue row before the
    /// files go), counted once however many files it has.
    static func unsentTotal(_ db: Database, scope: AccountScope) throws -> Int {
        let rows = try QueueRecord.filter(Column("ownerUserId") == scope.userId && Column("portal") == scope.portal).fetchAll(db)
        let waiting = try Int.fetchOne(db, sql: """
            SELECT COUNT(*) FROM (SELECT DISTINCT b.dataLayerId, b.layerKey, lower(b.globalId) FROM blob b
              WHERE b.ownerUserId = ? AND b.portal = ? AND b.state IN ('pending', 'uploading', 'failed', 'insert-sent')
              AND NOT EXISTS (SELECT 1 FROM queue q WHERE q.ownerUserId = ? AND q.portal = ? AND q.dataLayerId = b.dataLayerId
                              AND q.layerKey = b.layerKey AND lower(q.globalId) = lower(b.globalId)))
            """, arguments: [scope.userId, scope.portal, scope.userId, scope.portal]) ?? 0
        return sum(byCollection(rows)).total + waiting
    }

    /// One collection's counts, or none.
    static func of(_ rows: [QueueRecord], collectionId: String) -> UnsentCounts {
        byCollection(rows)[collectionId] ?? UnsentCounts()
    }
}

/// The sign-out dialog's words and the Account hint, both from the count of edits still on the phone (Android
/// `SignOutDialog` and `account_unsent_hint`).
enum SignOutCopy {
    static func body(unsent: Int, drafts: Int = 0) -> String {
        let edits = unsent > 0 ? String.localizedStringWithFormat(NSLocalizedString("signout_body_unsent", comment: ""), unsent)
                               : String(localized: "signout_body")
        // Drafts not finished stay on the phone under the account too: the notice says so.
        guard drafts > 0 else { return edits }
        return edits + " " + String.localizedStringWithFormat(NSLocalizedString("signout_drafts", comment: ""), drafts)
    }

    static func hint(unsent: Int) -> String {
        String.localizedStringWithFormat(NSLocalizedString("account_unsent_hint", comment: ""), unsent)
    }
}
