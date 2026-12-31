// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI
import UIKit

/// The track log switch and, while recording, its progress. Android's "Track log" card.
struct TrackLogCard: View {
    @ObservedObject var log: TrackLog

    var body: some View {
        if !log.allowed {
            // The organization has turned track logging off: the card says so and offers no switch.
            InstrumentsCard(id: "instruments.track_off") {
                VStack(alignment: .leading, spacing: Spacing.s4) {
                    Text("loc_track_title").font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
                    Text("loc_track_off_by_org").font(FieldFont.secondary).foregroundStyle(Contour.muted)
                }
            }
        } else {
            switchCard
        }
    }

    private var switchCard: some View {
        InstrumentsCard(id: "instruments.track") {
            HStack(alignment: .center) {
                VStack(alignment: .leading, spacing: Spacing.s4) {
                    Text("loc_track_title").font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
                    Text(log.hasOwner || log.recording != nil ? "loc_track_subtitle" : "loc_track_need_signin").font(FieldFont.secondary).foregroundStyle(Contour.muted)
                }
                Spacer()
                Toggle("loc_track_title", isOn: Binding(get: { log.recording != nil }, set: { $0 ? log.start() : log.stop() }))
                    .labelsHidden()
                    .tint(Contour.accent)
                    .disabled(!log.hasOwner && log.recording == nil)
                    .accessibilityIdentifier("instruments.track_switch")
            }
            if let progress = log.recording {
                Text(verbatim: String(format: String(localized: "loc_track_recording"), progress.pointCount,
                                      InstrumentsFormat.distance(progress.distanceM)))
                    .font(FieldFont.secondary).foregroundStyle(Contour.ink)
                    .padding(.top, Spacing.s8)
                    .accessibilityIdentifier("instruments.track_progress")
            }
            if log.needsLocation {
                Text("loc_track_need_location").font(FieldFont.caption).foregroundStyle(Contour.danger)
                    .padding(.top, Spacing.s8)
                    .accessibilityIdentifier("instruments.track_need_location")
            }
        }
    }
}

/// The five newest tracks, each with Share GPX once it has ended. Android's "Recent tracks" card.
struct RecentTracksCard: View {
    @ObservedObject var log: TrackLog
    @State private var shared: SharedFile?

    var body: some View {
        InstrumentsCard(id: "instruments.tracks") {
            Text("loc_tracks_recent").font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
            if log.tracks.isEmpty {
                Text("loc_tracks_none").font(FieldFont.secondary).foregroundStyle(Contour.muted)
            }
            ForEach(Array(log.tracks.prefix(5)), id: \.id) { track in
                HStack(alignment: .center) {
                    VStack(alignment: .leading, spacing: 0) {
                        Text(verbatim: track.name).font(FieldFont.body).foregroundStyle(Contour.ink)
                        Text(verbatim: String(format: String(localized: "loc_track_summary"), track.pointCount,
                                              InstrumentsFormat.distance(track.distanceM)))
                            .font(FieldFont.caption).foregroundStyle(Contour.muted)
                    }
                    Spacer()
                    if track.endedAt != nil {
                        Button {
                            Task { if let url = await log.gpxFile(track.id) { shared = SharedFile(url: url) } }
                        } label: {
                            Text("loc_track_share").font(FieldFont.rowTitle).foregroundStyle(Contour.accent)
                                .frame(minHeight: Spacing.touchTarget)
                        }
                        .accessibilityIdentifier("instruments.share")
                    }
                }
                .padding(.top, Spacing.s4)
            }
        }
        .sheet(item: $shared) { ActivityView(url: $0.url) }
    }
}

/// A file on its way to the share sheet.
struct SharedFile: Identifiable {
    let url: URL
    var id: URL { url }
}

/// The system share sheet for a file.
struct ActivityView: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
