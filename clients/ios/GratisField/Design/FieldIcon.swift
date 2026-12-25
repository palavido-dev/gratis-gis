// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI
import UIKit

/// The icon set, the same Lucide drawings the Android app uses (built from its vector drawables by
/// tools/android_icons_to_assets.py), so the two apps look alike. Names are the asset names.
enum FieldIcons {
    static let arrowLeft = "lucide_arrow_left"
    static let battery = "lucide_battery"
    static let chevronDown = "lucide_chevron_down"
    static let chevronRight = "lucide_chevron_right"
    /// The needle points straight up, so the turned control shows where north is.
    static let compass = "lucide_navigation_2"
    static let crosshair = "lucide_crosshair"
    static let layers = "lucide_layers"
    static let list = "lucide_list"
    /// Records in view: a table, since a bulleted list reads as a legend to GIS users.
    static let table = "lucide_table"
    static let locateFixed = "lucide_locate_fixed"
    static let minus = "lucide_minus"
    static let moreVertical = "lucide_ellipsis_vertical"
    static let navigation = "lucide_navigation"
    static let route = "lucide_route"
    static let move = "lucide_move"
    static let plus = "lucide_plus"
    static let search = "lucide_search"
    static let cloudOff = "lucide_cloud_off"
    static let circleSlash = "lucide_circle_slash"
    static let cloudDownload = "lucide_cloud_download"
    static let wifiOff = "lucide_wifi_off"
    static let clipboardList = "lucide_clipboard_list"
    static let x = "lucide_x"
    static let map = "lucide_map"
    static let check = "lucide_check"
    static let account = "lucide_circle_user_round"
    static let cloudUpload = "lucide_cloud_upload"
    static let mic = "lucide_mic"
    static let pencil = "lucide_pencil"
    static let alertTriangle = "lucide_triangle_alert"
    static let checkCircle = "lucide_circle_check"
    static let image = "lucide_image"
    static let listChecks = "lucide_list_checks"
    static let satellite = "lucide_satellite"
}

/// One Lucide icon, drawn in the surrounding foreground colour. 24 pt by default, like Android.
struct FieldIcon: View {
    let name: String
    var size: CGFloat = 24

    init(_ name: String, size: CGFloat = 24) {
        self.name = name
        self.size = size
    }

    var body: some View {
        Image(name)
            .renderingMode(.template)
            .resizable()
            .scaledToFit()
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}
