// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

@main
struct GratisFieldApp: App {
    @StateObject private var router = AppRouter()
    @StateObject private var settings = AppSettings()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(router)
                .environmentObject(settings)
                .preferredColorScheme(settings.theme.colorScheme)
                .tint(Contour.accent)
        }
    }
}

/// The navigation stack: Collections at the bottom, everything else pushed on top.
struct RootView: View {
    @EnvironmentObject private var router: AppRouter
    @EnvironmentObject private var settings: AppSettings

    var body: some View {
        NavigationStack(path: $router.path) {
            CollectionsScreen()
                .navigationDestination(for: Destination.self) { destination in
                    switch destination {
                    case .account: AccountScreen()
                    case .outbox: ScreenPlaceholder(titleKey: "screen_outbox", detail: "Slice I8")
                    case .collection: ScreenPlaceholder(titleKey: "screen_collections", detail: "Slice I3")
                    case .map: ScreenPlaceholder(titleKey: "screen_map", detail: "Slice I5")
                    case .offlineAreas: ScreenPlaceholder(titleKey: "screen_offline_areas", detail: "Slice I4")
                    case .featureDetails: ScreenPlaceholder(titleKey: "screen_feature_details", detail: "Slice I7")
                    case .locationInstruments: ScreenPlaceholder(titleKey: "account_title", detail: "Slice I12")
                    }
                }
        }
        .onAppear { UIApplication.shared.isIdleTimerDisabled = settings.keepScreenOn }
        .onChange(of: settings.keepScreenOn) { UIApplication.shared.isIdleTimerDisabled = $0 }
    }
}
