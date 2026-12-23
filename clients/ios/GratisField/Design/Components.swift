// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI
import UIKit

/// The shared kit, the same parts as the Android `Components.kt`: 48pt targets,
/// 56pt for the actions used on every record, 13pt the smallest text, status
/// carried by an icon and a word as well as a colour.

/// What a chip or banner is saying. Colour is never the only signal: callers
/// pair a tone with an icon and a word.
enum FieldTone {
    case neutral, success, warn, danger, info

    var text: Color {
        switch self {
        case .neutral: return Contour.ink
        case .success: return Contour.success
        case .warn: return Contour.warn
        case .danger: return Contour.danger
        case .info: return Contour.info
        }
    }

    /// An opaque-looking tint of the status colour over the surface.
    var fill: Color {
        self == .neutral ? Contour.surface2 : text.opacity(0.12)
    }

    var border: Color {
        self == .neutral ? Contour.border : text.opacity(0.4)
    }
}

/// The one filled action on a screen: Submit, Next, Add Point. 56pt tall.
struct PrimaryButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(FieldFont.rowTitle)
            .foregroundStyle(Contour.accentInk)
            .frame(maxWidth: .infinity, minHeight: Spacing.commitButton)
            .padding(.horizontal, 20)
            .background(Contour.accent.opacity(isEnabled ? (configuration.isPressed ? 0.85 : 1) : 0.4),
                        in: RoundedRectangle(cornerRadius: Radius.md))
    }
}

/// An outlined action beside a primary one: Back, Save draft, Update. 56pt tall.
struct SecondaryButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(FieldFont.rowTitle)
            .foregroundStyle(Contour.accent.opacity(isEnabled ? 1 : 0.4))
            .frame(maxWidth: .infinity, minHeight: Spacing.commitButton)
            .padding(.horizontal, 20)
            .background(configuration.isPressed ? Contour.surface2 : Color.clear,
                        in: RoundedRectangle(cornerRadius: Radius.md))
            .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(Contour.border, lineWidth: 1.5))
    }
}

/// An outlined action that throws something away: Discard, Sign out, Remove.
/// Always confirmed by the caller.
struct DangerButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(FieldFont.rowTitle)
            .foregroundStyle(Contour.danger)
            .frame(maxWidth: .infinity, minHeight: Spacing.commitButton)
            .padding(.horizontal, 20)
            .background(configuration.isPressed ? Contour.danger.opacity(0.12) : Color.clear,
                        in: RoundedRectangle(cornerRadius: Radius.md))
            .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(Contour.danger, lineWidth: 1.5))
    }
}

/// A message bar: an icon, a sentence, an optional action. Offline notices,
/// warnings, errors.
struct Banner<Action: View>: View {
    /// A Lucide icon from `FieldIcons`, or a system symbol where no Lucide one fits.
    enum Glyph { case lucide(String), system(String) }

    let text: LocalizedStringKey
    let tone: FieldTone
    let glyph: Glyph
    var verbatim: String? = nil
    @ViewBuilder var action: () -> Action

    var body: some View {
        HStack(spacing: Spacing.s12) {
            Group {
                switch glyph {
                case .lucide(let name): FieldIcon(name, size: 22)
                case .system(let name): Image(systemName: name)
                }
            }
            .foregroundStyle(tone.text).accessibilityHidden(true)
            Group {
                if let verbatim { Text(verbatim: verbatim) } else { Text(text) }
            }
            .font(FieldFont.secondary).foregroundStyle(Contour.ink)
            .frame(maxWidth: .infinity, alignment: .leading)
            action()
        }
        .padding(Spacing.s12)
        .background(tone.fill, in: RoundedRectangle(cornerRadius: Radius.lg))
        .overlay(RoundedRectangle(cornerRadius: Radius.lg).stroke(tone.border, lineWidth: 1))
        .accessibilityElement(children: .combine)
    }
}

extension Banner where Action == EmptyView {
    /// Runtime text (server or system errors): shown as is, never looked up as a string key.
    init(verbatim text: String, tone: FieldTone, icon: String) {
        self.init(text: LocalizedStringKey(""), tone: tone, glyph: .lucide(icon), verbatim: text) { EmptyView() }
    }

    init(verbatim text: String, tone: FieldTone, systemImage: String) {
        self.init(text: LocalizedStringKey(""), tone: tone, glyph: .system(systemImage), verbatim: text) { EmptyView() }
    }

    init(_ text: LocalizedStringKey, tone: FieldTone, icon: String) {
        self.init(text: text, tone: tone, glyph: .lucide(icon)) { EmptyView() }
    }

    init(_ text: LocalizedStringKey, tone: FieldTone, systemImage: String) {
        self.init(text: text, tone: tone, glyph: .system(systemImage)) { EmptyView() }
    }
}

/// A small status pill: an icon and a word, tinted by tone.
struct StatusChip: View {
    let text: LocalizedStringKey
    let tone: FieldTone
    var systemImage: String?
    /// A Lucide icon from `FieldIcons`, used in place of a system symbol.
    var icon: String?
    /// Show the icon alone (the word is still read by VoiceOver), as the header does beside other chips on a phone.
    var iconOnly = false
    /// Text that is shown as it is (a count), never looked up as a string key.
    var verbatim: String?

    var body: some View {
        HStack(spacing: Spacing.s4) {
            if let icon { FieldIcon(icon, size: 18) } else if let systemImage { Image(systemName: systemImage).accessibilityHidden(true) }
            // One line always: a chip that wraps ("Not on / device") makes neighbours uneven.
            if !iconOnly { if let verbatim { Text(verbatim: verbatim) } else { Text(text) } }
        }
        .lineLimit(1).fixedSize(horizontal: true, vertical: false)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(verbatim.map { Text(verbatim: $0) } ?? Text(text))
        .font(FieldFont.caption.weight(.medium))
        .foregroundStyle(tone.text)
        .padding(.horizontal, Spacing.s8).padding(.vertical, Spacing.s4)
        .background(tone.fill, in: Capsule())
        .overlay(Capsule().stroke(tone.border, lineWidth: 1))
    }
}

/// A row in a list, as in the PWA catalog: a title (two lines at most), a meta
/// line, and a chevron when it opens something. At least 72pt tall.
struct FieldListRow: View {
    let title: String
    var meta: String?
    var showsChevron = true

    var body: some View {
        HStack(spacing: Spacing.s16) {
            VStack(alignment: .leading, spacing: Spacing.s4) {
                Text(title).font(FieldFont.rowTitle).foregroundStyle(Contour.ink).lineLimit(2)
                if let meta { Text(meta).font(FieldFont.secondary).foregroundStyle(Contour.muted) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if showsChevron {
                Image(systemName: "chevron.right").foregroundStyle(Contour.muted).accessibilityHidden(true)
            }
        }
        .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s12)
        .frame(minHeight: 72)
        .contentShape(Rectangle())
    }
}

/// The bar at the top of a screen, as Android's `FieldHeader`: a teal back arrow, a bold one-line title, then the
/// actions (chips, buttons), with a hairline below. It draws under the status bar and replaces the system bar.
/// One row of the menu a header title can open (the map's collection switcher).
struct TitleChoice: Identifiable, Equatable {
    let id: String
    let label: String
}

struct FieldHeader<Actions: View>: View {
    let title: String
    var onBack: (() -> Void)?
    /// More than one choice turns the title into a menu with a chevron, as on Android's map; picking one calls `onChoose`.
    var choices: [TitleChoice] = []
    var onChoose: ((String) -> Void)?
    @ViewBuilder var actions: () -> Actions

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: Spacing.s8) {
                if let onBack {
                    Button(action: onBack) {
                        FieldIcon(FieldIcons.arrowLeft).foregroundStyle(Contour.accent)
                            .frame(width: Spacing.touchTarget, height: Spacing.touchTarget)
                    }
                    .accessibilityLabel(Text("nav_back"))
                } else {
                    Spacer().frame(width: Spacing.s12)
                }
                if choices.count > 1 {
                    Menu {
                        ForEach(choices) { choice in
                            Button(choice.label) { onChoose?(choice.id) }
                        }
                    } label: {
                        HStack(spacing: Spacing.s4) {
                            Text(verbatim: title).font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
                                .lineLimit(1).truncationMode(.tail)
                            FieldIcon(FieldIcons.chevronDown).foregroundStyle(Contour.ink)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .frame(minHeight: Spacing.touchTarget)
                    }
                    .accessibilityIdentifier("map.title_menu")
                } else {
                    Text(verbatim: title).font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
                        .lineLimit(1).truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityAddTraits(.isHeader)
                }
                actions()
            }
            .padding(.horizontal, Spacing.s4)
            .frame(minHeight: 56)
            Rectangle().fill(Contour.border).frame(height: 1)
        }
        .background(Contour.surface1.ignoresSafeArea(edges: .top))
    }
}

private struct FieldScreenModifier<Actions: View>: ViewModifier {
    let title: String
    let showsBack: Bool
    var onBack: (() -> Void)?
    var choices: [TitleChoice] = []
    var onChoose: ((String) -> Void)?
    @ViewBuilder let actions: () -> Actions
    @Environment(\.dismiss) private var dismiss

    func body(content: Content) -> some View {
        VStack(spacing: 0) {
            FieldHeader(title: title, onBack: showsBack ? (onBack ?? { dismiss() }) : nil, choices: choices, onChoose: onChoose, actions: actions)
            content.frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .toolbar(.hidden, for: .navigationBar)
        .background(SwipeBackEnabler())
    }
}

extension View {
    /// Put the field header above this screen in place of the system navigation bar: a teal back arrow (it goes back
    /// unless `onBack` says otherwise), a bold one-line title, and the actions on the right. Swipe-back still works.
    func fieldScreen<Actions: View>(title: String, showsBack: Bool = true, onBack: (() -> Void)? = nil,
                                    choices: [TitleChoice] = [], onChoose: ((String) -> Void)? = nil,
                                    @ViewBuilder actions: @escaping () -> Actions) -> some View {
        modifier(FieldScreenModifier(title: title, showsBack: showsBack, onBack: onBack, choices: choices, onChoose: onChoose, actions: actions))
    }

    func fieldScreen(title: String, showsBack: Bool = true, onBack: (() -> Void)? = nil) -> some View {
        fieldScreen(title: title, showsBack: showsBack, onBack: onBack) { EmptyView() }
    }
}

/// Hiding the system bar turns off the edge-swipe to go back. This puts it back for the navigation controller this
/// screen sits in, and only that one: it takes over the pop gesture's delegate while the screen is showing and hands
/// the old one back when it goes. The gesture starts only with something to go back to and no push or pop running.
private struct SwipeBackEnabler: UIViewControllerRepresentable {
    func makeCoordinator() -> Gate { Gate() }

    func makeUIViewController(context: Context) -> Probe { Probe(gate: context.coordinator) }

    func updateUIViewController(_ uiViewController: Probe, context: Context) {}

    final class Gate: NSObject, UIGestureRecognizerDelegate {
        weak var nav: UINavigationController?
        weak var original: UIGestureRecognizerDelegate?

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard let nav else { return false }
            return nav.viewControllers.count > 1 && nav.transitionCoordinator == nil
        }
    }

    final class Probe: UIViewController {
        let gate: Gate
        init(gate: Gate) {
            self.gate = gate
            super.init(nibName: nil, bundle: nil)
        }

        required init?(coder: NSCoder) { fatalError("not used") }

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            guard let nav = navigationController, let gesture = nav.interactivePopGestureRecognizer else { return }
            if gesture.delegate !== gate {
                gate.nav = nav
                gate.original = gesture.delegate
                gesture.delegate = gate
            }
        }

        override func viewWillDisappear(_ animated: Bool) {
            super.viewWillDisappear(animated)
            if let gesture = gate.nav?.interactivePopGestureRecognizer, gesture.delegate === gate {
                gesture.delegate = gate.original
            }
        }
    }
}

/// A control floating on the map: Layers, Locate, the compass, zoom. 48 pt, opaque (never translucent over the
/// map), with a border and a small shadow.
struct MapControl: View {
    let icon: String
    let label: LocalizedStringKey
    var round = true
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            FieldIcon(icon)
                .foregroundStyle(Contour.accent)
                .frame(width: Spacing.touchTarget, height: Spacing.touchTarget)
                .background(Contour.surface1, in: controlShape)
                .overlay(controlShape.stroke(Contour.border, lineWidth: 1))
                .shadow(color: .black.opacity(0.25), radius: 2, y: 1)
        }
        .accessibilityLabel(Text(label))
    }

    private var controlShape: AnyShape { round ? AnyShape(Circle()) : AnyShape(RoundedRectangle(cornerRadius: Radius.md)) }
}

/// The Add button on the map: a 56 pt circle in the accent with a white ring and a heavy plus, as in the PWA.
struct AddFab: View {
    let label: LocalizedStringKey
    var enabled = true
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            FieldIcon(FieldIcons.plus, size: 32)
                .foregroundStyle(Contour.accentInk)
                .frame(width: Spacing.fab, height: Spacing.fab)
                .background(Contour.accent, in: Circle())
                .overlay(Circle().stroke(Color.white, lineWidth: 3))
                .shadow(color: .black.opacity(0.3), radius: 6, y: 3)
                .opacity(enabled ? 1 : 0.4)
        }
        .disabled(!enabled)
        .accessibilityLabel(Text(label))
    }
}

extension View {
    /// Keeps a screen's content a readable width on a wide window (an iPad): at most `maxWidth` points, centred.
    /// On a phone the window is narrower than that, so nothing changes.
    func readableWidth(_ maxWidth: CGFloat = 600) -> some View {
        frame(maxWidth: maxWidth).frame(maxWidth: .infinity)
    }
}

/// Lays chips out left to right and starts a new row when the next one does not fit (Android's FlowRow).
/// Whole chips move, so none of them wraps its own text.
struct ChipFlow: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rows = arrange(width: proposal.width ?? .infinity, subviews: subviews)
        return CGSize(width: rows.width, height: rows.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let rows = arrange(width: bounds.width, subviews: subviews)
        for (i, f) in rows.frames.enumerated() {
            subviews[i].place(at: CGPoint(x: bounds.minX + f.minX, y: bounds.minY + f.minY), proposal: ProposedViewSize(f.size))
        }
    }

    private func arrange(width: CGFloat, subviews: Subviews) -> (frames: [CGRect], width: CGFloat, height: CGFloat) {
        var frames: [CGRect] = []
        var x: CGFloat = 0, y: CGFloat = 0, rowH: CGFloat = 0, maxX: CGFloat = 0
        for v in subviews {
            let size = v.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > width { x = 0; y += rowH + spacing; rowH = 0 }
            frames.append(CGRect(origin: CGPoint(x: x, y: y), size: size))
            x += size.width + spacing; rowH = max(rowH, size.height); maxX = max(maxX, x - spacing)
        }
        return (frames, maxX, y + rowH)
    }
}
