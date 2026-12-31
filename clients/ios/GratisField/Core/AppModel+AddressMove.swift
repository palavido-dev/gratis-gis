// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Unsent work made on another address of what may be the same portal. Nothing moves until the person says so.
extension AppModel {
    /// Look for unsent work filed under another address. Changes nothing when offline or when nothing passes the new address's check.
    func lookForMovedWork(includeKept: Bool = false) async {
        // An offer made for someone else is gone, and this person is looked at on their own.
        let scope = await accountScope()
        if let offer = addressOffer, !AddressMove.isFor(offer, scope) { addressOffer = nil }
        guard addressOffer == nil, !addressLooking, let scope, let client else { return }
        addressLooking = true
        defer { addressLooking = false }
        let found = await AddressMove.find(db: database, scope: scope, includeKept: includeKept) { await client.checkFieldAccess(collectionId: $0) }
        // The person may have signed out or switched while the new address was being asked.
        if case .ask(let offer) = found, await accountScope() == scope { addressOffer = offer }
    }

    func moveWorkHere(_ offer: AddressMove.Offer) async {
        addressOffer = nil
        // The question belongs to the person it was asked of: checked again here, not only when it was made.
        guard let scope = await accountScope(), AddressMove.isFor(offer, scope) else { return }
        await AddressMove.apply(db: database, scope: scope, offer: offer)
        await refreshAddressWaiting()
    }

    func keepWorkWhereItIs(_ offer: AddressMove.Offer) async {
        addressOffer = nil
        guard let scope = await accountScope(), AddressMove.isFor(offer, scope) else { return }
        await AddressMove.keep(db: database, scope: scope, from: offer.from)
        await refreshAddressWaiting()
    }

    func refreshAddressWaiting() async {
        guard let scope = await accountScope() else { addressWaiting = nil; addressOtherVersion = nil; return }
        addressWaiting = await AddressMove.waiting(db: database, scope: scope)
        addressOtherVersion = await AddressMove.otherVersions(db: database, scope: scope)
    }

    /// Open the other version of those records instead (the two trade places; doing it again trades back).
    /// Returns how many were left alone because an edit screen has them open; the Outbox tells the person to close it first.
    @discardableResult
    func switchToOtherVersion() async -> Int {
        guard let scope = await accountScope(), let other = await AddressMove.otherVersions(db: database, scope: scope) else { return 0 }
        let done = await AddressMove.switchVersions(db: database, scope: scope, from: other.from, open: OpenEdits.keys())
        await refreshAddressWaiting()
        return done.open
    }

    /// Signing out takes any question about it away, so the next person never sees it.
    func clearAddressQuestion() {
        addressOffer = nil
        addressWaiting = nil
        addressOtherVersion = nil
    }
}
