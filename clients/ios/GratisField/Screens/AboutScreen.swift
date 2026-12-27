// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// About: the app's version, its license, where the source code lives, and the open-source
/// notices that MIT and BSD licenses require to ship with the app.
struct AboutScreen: View {
    static let sourceURL = URL(string: "https://github.com/palavido-dev/gratis-gis")!

    /// Third-party components shipped in the app. Names and license names are not translated.
    /// The full license text of each is shown when its row is tapped.
    static let acknowledgements: [(name: String, license: String, notice: String, text: String)] = [
        ("GRDB.swift", "MIT", "Copyright (C) 2015-2025 Gwendal Roué", LicenseTexts.grdb),
        ("MapLibre Native for iOS", "BSD-2-Clause", "Copyright (c) 2021 MapLibre contributors", LicenseTexts.maplibre),
        ("re2js", "MIT", "Copyright (c) 2023 Oleksii Vasyliev", LicenseTexts.re2js),
        ("Lucide icons", "ISC", "Copyright (c) Lucide Icons and Contributors; portions (c) Cole Bemis (Feather, MIT)", LicenseTexts.lucide),
        ("Offline basemap test sample", "ODbL", "Map data from OpenStreetMap contributors, via Protomaps", LicenseTexts.osm),
    ]

    var body: some View {
        Form {
            Section {
                HStack {
                    Text("Field app").font(FieldFont.secondary)
                    Spacer()
                    Text(AppVersion.current).font(FieldFont.secondary).foregroundStyle(Contour.muted)
                }
                Text("about_license_body").font(FieldFont.secondary)
                Text("about_photo_credit").font(FieldFont.secondary)
                Link(destination: Self.sourceURL) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("about_source_code").font(FieldFont.rowTitle)
                        Text(verbatim: Self.sourceURL.absoluteString).font(FieldFont.caption).foregroundStyle(Contour.muted)
                    }
                }
                .accessibilityIdentifier("about.source_link")
            }
            Section("about_acknowledgements") {
                ForEach(Array(Self.acknowledgements.enumerated()), id: \.offset) { _, item in
                    NavigationLink {
                        ScrollView {
                            Text(verbatim: item.text).font(FieldFont.mono).padding()
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .navigationTitle(Text(verbatim: item.name))
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: "\(item.name) (\(item.license))").font(FieldFont.rowTitle)
                            Text(verbatim: item.notice).font(FieldFont.caption).foregroundStyle(Contour.muted)
                        }
                    }
                }
            }
        }
        .navigationTitle(Text("about_title"))
        .accessibilityIdentifier("about.screen")
    }
}
