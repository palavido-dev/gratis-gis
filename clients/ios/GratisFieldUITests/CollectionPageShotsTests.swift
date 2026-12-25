// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest

/// The collection page in each of its states, in light and dark, as pictures for review. The app draws the page from
/// plain values (CollectionPageGallery, Debug builds only), so no portal or sign-in is involved. The long-name state
/// is also taken at an accessibility text size, where the tiles stack in one column.
final class CollectionPageShotsTests: FieldUITestCase {
    private let keys = ["not-downloaded", "downloading", "downloaded", "unsent", "offline", "refused", "no-add", "long-name", "map", "tile-alignment"]

    private func take(_ key: String, dark: Bool, largeText: Bool = false) {
        app.terminate()
        app.launchEnvironment["GG_UITEST_COLLECTION_PAGE"] = key
        app.launchEnvironment["GG_UITEST_DARK"] = dark ? "1" : "0"
        app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US", "-AppleInterfaceStyle", dark ? "Dark" : "Light"]
        if largeText { app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityL"] }
        app.launch()
        XCTAssertTrue(waitFor(element("collection.title"), 30), "the page for \(key) did not appear")
        shot("\(key)-\(dark ? "dark" : "light")\(largeText ? "-large-text" : "")")
    }

    func testEveryStateInLightAndDark() {
        for key in keys {
            take(key, dark: false)
            take(key, dark: true)
        }
        take("long-name", dark: false, largeText: true)
        take("long-name", dark: true, largeText: true)
        take("unsent", dark: true, largeText: true)
    }
}
