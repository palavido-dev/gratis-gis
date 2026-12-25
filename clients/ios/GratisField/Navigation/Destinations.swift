// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Every place the app can push on top of Collections, as navigation values.
/// Mirrors the Android `Destinations.kt`. The form is not a destination: it
/// opens over the map. There is no tab bar; the map's back button returns to
/// the Collections list, as on Android.
enum Destination: Hashable {
    /// One collection's page (download, open on the map, drafts).
    case collection(id: String, showDrafts: Bool = false)
    /// The map of one collection. `openDownload` opens its "Download this area" sheet on arrival.
    case map(collectionId: String, openDownload: Bool = false)
    /// One collection's offline areas.
    case offlineAreas(collectionId: String)
    /// What this phone submitted to one collection in the last two weeks, by day.
    case submissions(collectionId: String)
    /// Tap mode: one collection's board of tap buttons. One tap saves a point at the GPS fix with the button's presets.
    case tap(collectionId: String)
    /// Feature details.
    case featureDetails
    /// Location and instruments: the external receiver, the track log.
    case locationInstruments
    /// Account and storage.
    case account
    /// What is queued on this device.
    case outbox
    /// The same, opened from one collection's page: that collection's records and photos are listed first.
    case collectionOutbox(collectionId: String)
}

/// The navigation stack's path. Screens push through this so the stack can be
/// tested, and later restored, without a view.
final class AppRouter: ObservableObject {
    @Published var path: [Destination] = []

    func push(_ destination: Destination) { path.append(destination) }
    func pop() { if !path.isEmpty { path.removeLast() } }
    func popToRoot() { path.removeAll() }
}
