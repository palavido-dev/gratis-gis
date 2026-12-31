// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// A ranking question, as on the web and Android: the choices the person has ranked in order (each can move up, move
/// down or be taken out), and the ones not ranked yet, which are added at the end. The answer is the ranked values in
/// order. There is no drag: a thumb uses the arrows, and so does VoiceOver.
struct RankingQuestionView: View {
    let question: FormQuestion
    let path: String
    let label: String
    let stored: [String]
    let enabled: Bool
    let onChange: ([String]) -> Void

    var body: some View {
        let ranked = RankingOrder.of(question, stored)
        let left = question.choices.filter { !ranked.contains($0.value) }
        let full = ranked.count >= RankingOrder.cap(question)
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Text(verbatim: label).font(FieldFont.label).foregroundStyle(Contour.ink)
            Text("form_ranked").font(FieldFont.caption).foregroundStyle(Contour.muted)
            if ranked.isEmpty {
                Text("form_ranking_empty").font(FieldFont.body).foregroundStyle(Contour.muted)
                    .accessibilityIdentifier("form.rank.empty.\(path)")
            }
            ForEach(Array(ranked.enumerated()), id: \.element) { i, v in
                HStack {
                    Text(verbatim: "\(i + 1).").foregroundStyle(Contour.muted).accessibilityIdentifier("form.rank.number.\(path).\(v)")
                    Text(verbatim: name(v)).foregroundStyle(Contour.ink)
                    if !RankingOrder.isChoice(question, v) {
                        Text("form_rank_removed").font(FieldFont.caption).foregroundStyle(Contour.danger)
                            .accessibilityIdentifier("form.rank.removed.\(path).\(v)")
                    }
                    Spacer()
                    if enabled {
                        button("chevron.up", "form_rank_up", v, id: "up", off: i == 0) { moveTo(v, i - 1, in: ranked) }
                        button("chevron.down", "form_rank_down", v, id: "down", off: i == ranked.count - 1) { moveTo(v, i + 1, in: ranked) }
                        button("xmark.circle", "form_rank_remove", v, id: "remove", off: false) { onChange(RankingOrder.remove(ranked, v)) }
                    }
                }
                .frame(minHeight: 44)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("form.rank.item.\(path).\(v)")
            }
            if !left.isEmpty {
                Text("form_ranking_available").font(FieldFont.caption).foregroundStyle(Contour.muted).padding(.top, Spacing.s4)
                ForEach(left, id: \.value) { c in
                    Button { onChange(RankingOrder.add(question, ranked, c.value)) } label: {
                        HStack { Text(verbatim: c.label).foregroundStyle(Contour.ink); Spacer() }.frame(minHeight: 44)
                    }
                    .buttonStyle(.bordered)
                    .disabled(!enabled || full)
                    .accessibilityIdentifier("form.rank.add.\(path).\(c.value)")
                }
            }
        }
        // A container keeps its own id and lets the ids inside it through (a bare identifier here replaced all of them).
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("form.input.\(path)")
    }

    /// Moves `v` to place `to` and says where it went, since nothing on screen does for VoiceOver: "Beta, 2 of 4".
    private func moveTo(_ v: String, _ to: Int, in ranked: [String]) {
        guard let from = ranked.firstIndex(of: v) else { return }
        let next = RankingOrder.move(ranked, from: from, to: to)
        guard next != ranked, let at = next.firstIndex(of: v) else { return }
        onChange(next)
        // A moment later, so VoiceOver does not cut the announcement off when focus moves with the row.
        let said = String(format: String(localized: "form_rank_moved"), name(v), at + 1, next.count)
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 600_000_000)
            UIAccessibility.post(notification: .announcement, argument: said)
        }
    }

    private func name(_ v: String) -> String { question.choices.first(where: { $0.value == v })?.label ?? v }

    private func button(_ symbol: String, _ key: String.LocalizationValue, _ v: String, id: String, off: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) { Image(systemName: symbol).frame(minWidth: 44, minHeight: 44) }
            .buttonStyle(.plain)
            .disabled(off)
            .accessibilityLabel(Text(verbatim: "\(String(localized: key)): \(name(v))"))
            .accessibilityIdentifier("form.rank.\(id).\(path).\(v)")
    }
}
