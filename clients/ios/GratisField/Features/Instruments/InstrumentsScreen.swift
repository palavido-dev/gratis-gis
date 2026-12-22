// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// The cards other slices put on the Location screen. The receiver card (whose fix is in use and how good it is) is
/// built in; the rest come from the slice that owns them, so each lives in its own file.
struct InstrumentsSections {
    /// The list of receivers to choose from (Bluetooth), below the track log.
    var receivers: AnyView?
    /// The track log switch, between the receiver card and the receivers.
    var tracks: AnyView?
    /// Recent tracks to share as GPX, last.
    var recent: AnyView?
}

/// "Location and instruments", reached from the map's More menu: which receiver feeds the position and how good it is,
/// the track log switch, the receivers to choose from, and recent tracks to share as GPX. Mirrors Android's
/// `LocationInstrumentsScreen` (design screen 1k), in the same order.
///
/// The phone's own GPS reports a position and its accuracy; iOS gives the app no satellite count and no HDOP or PDOP
/// for it, so those figures appear only when an external receiver supplies them (as on Android).
struct InstrumentsScreen: View {
    @StateObject var model: InstrumentsModel
    var sections = InstrumentsSections()

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Spacing.s12) {
                Text("loc_title").font(FieldFont.title).foregroundStyle(Contour.ink)
                    .accessibilityAddTraits(.isHeader)
                ReceiverCard(state: model.state)
                if let tracks = sections.tracks { tracks }
                if let receivers = sections.receivers { receivers }
                if let recent = sections.recent { recent }
            }
            .padding(Spacing.s16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(Contour.surface0)
        .accessibilityIdentifier("instruments.screen")
        .fieldScreen(title: "")
        .onAppear { model.appear() }
        .onDisappear { model.disappear() }
    }
}

/// A bordered card, the look of Android's private `Card`.
struct InstrumentsCard<Content: View>: View {
    var tint: Color?
    let id: String
    @ViewBuilder var content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s4, content: content)
            .padding(Spacing.s12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Contour.surface1)
            .clipShape(RoundedRectangle(cornerRadius: Radius.md))
            .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(tint ?? Contour.border, lineWidth: 1))
            // A container: its identifier names the card only, and every child keeps its own.
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier(id)
    }
}

/// Whose fix is in use and how good it is: the phone's GPS (accuracy only), or the receiver with its summary line,
/// HDOP, PDOP and the age of the corrections.
struct ReceiverCard: View {
    let state: InstrumentsState

    var body: some View {
        InstrumentsCard(tint: state.receiver != nil ? Contour.success : nil, id: "instruments.receiver") {
            if let info = state.receiver {
                HStack(alignment: .center) {
                    VStack(alignment: .leading, spacing: Spacing.s4) {
                        Text(verbatim: info.name).font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
                            .accessibilityIdentifier("instruments.receiver_name")
                        Text(verbatim: InstrumentsFormat.receiverSummary(info, accuracyM: state.fix?.accuracyM, satellites: state.satellitesUsed))
                            .font(FieldFont.secondary).foregroundStyle(Contour.muted)
                            .accessibilityIdentifier("instruments.receiver_summary")
                    }
                    Spacer()
                    Text("loc_in_use").font(FieldFont.label).foregroundStyle(Contour.success)
                }
                HStack {
                    metric("loc_hdop", info.hdop.map(InstrumentsFormat.number) ?? "–")
                    Spacer()
                    metric("loc_pdop", info.pdop.map(InstrumentsFormat.number) ?? "–")
                    Spacer()
                    metric("loc_corrections", info.correctionAgeS.map { String(format: String(localized: "loc_corrections_age"), InstrumentsFormat.number($0)) } ?? "–")
                }
                .padding(.top, Spacing.s8)
            } else {
                Text("loc_phone_gps").font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
                Text(verbatim: state.fix?.accuracyM.map(InstrumentsFormat.accuracy) ?? String(localized: "loc_waiting"))
                    .font(FieldFont.secondary).foregroundStyle(Contour.muted)
                    .accessibilityIdentifier("instruments.phone_accuracy")
            }
            if let line = state.linkLine {
                Text(verbatim: line).font(FieldFont.caption).foregroundStyle(Contour.muted)
                    .padding(.top, Spacing.s8).accessibilityIdentifier("instruments.link")
            }
            if state.receiver == nil && state.phoneFallback {
                Text("loc_phone_fallback").font(FieldFont.caption).foregroundStyle(Contour.muted)
            }
        }
    }

    private func metric(_ label: LocalizedStringKey, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(label).font(FieldFont.caption).foregroundStyle(Contour.muted)
            Text(verbatim: value).font(FieldFont.secondary).foregroundStyle(Contour.ink)
        }
    }
}
