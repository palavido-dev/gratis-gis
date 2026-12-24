// SPDX-License-Identifier: AGPL-3.0-or-later
#if DEBUG
import SwiftUI

/// The collection page in each state it has, drawn from plain values with no portal behind it. The screenshot UI test
/// launches the app with `GG_UITEST_COLLECTION_PAGE=<key>` (Debug builds only, compiled out of the TestFlight archive)
/// and takes a picture; light or dark and the text size come from the launch arguments.
enum CollectionPageGalleryStates {
    static let keys = ["not-downloaded", "downloading", "downloaded", "unsent", "offline", "refused", "no-add", "long-name", "map"]

    static func state(_ key: String) -> CollectionPageState {
        var s = CollectionPageState(title: "Invasive Species Sighting (example)", formFirst: true, hasMap: false, targetLabels: ["Sighting"])
        let summary = String(format: String(localized: "offline_data_summary"), 2, 140, "Dec 24, 2:06 PM")
        s.phoneDetail = String(localized: "collection_not_downloaded")
        switch key {
        case "downloading":
            s.running = true
            s.phoneDetail = String(format: String(localized: "offline_downloading_features"), 2, 61)
        case "downloaded":
            s.downloaded = true
            s.phoneDetail = summary
        case "unsent":
            s.downloaded = true; s.phoneDetail = summary
            s.toSend = 3; s.needYou = 1; s.drafts = 2
        case "offline":
            s.online = false
            s.downloaded = true; s.phoneDetail = summary
            s.toSend = 1
        case "refused":
            s.downloaded = true; s.phoneDetail = summary
            s.toSend = 1; s.refusedPhotos = 2
        case "no-add":
            s.downloaded = true; s.phoneDetail = summary
            s.canAdd = false; s.targetLabels = []
        case "long-name":
            s.title = "Stormwater Outfall Inspection and Illicit Discharge Reporting, North District (example)"
            s.downloaded = true; s.phoneDetail = summary
            s.toSend = 2; s.drafts = 1
        case "map":
            s.title = "Park Amenities Condition Survey (example)"
            s.formFirst = false; s.hasMap = true; s.targetLabels = []
            s.downloaded = true; s.phoneDetail = summary
            s.tapMode = true; s.toSend = 1; s.drafts = 1
        default: break
        }
        return s
    }
}

struct CollectionPageGallery: View {
    let key: String

    var body: some View {
        VStack(spacing: 0) {
            FieldHeader(title: "", onBack: {}) { EmptyView() }
            ScrollView {
                CollectionPageView(state: CollectionPageGalleryStates.state(key), actions: CollectionPageActions())
                    .padding(Spacing.gutter)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .background(Contour.surface0)
        .preferredColorScheme(ProcessInfo.processInfo.environment["GG_UITEST_DARK"] == "1" ? .dark : .light)
        .accessibilityIdentifier("gallery.collection_page")
    }
}
#endif
