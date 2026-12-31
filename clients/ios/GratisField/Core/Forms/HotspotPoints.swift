// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// An image hotspot's answer, as the web keeps it: a list of `{x, y}`, each a fraction (0 to 1) of the picture's width and
/// height. One point (the question allows one): a tap replaces it. More: a tap adds a point, and past the limit the oldest
/// points go, so the numbers shift. The web's Clear stores an empty list, and so does this. Nothing here depends on the
/// picture having loaded. Mirrors Android's `HotspotPoints`.
enum HotspotPoints {
    struct Point: Equatable {
        var x: Double
        var y: Double
    }

    /// The points held now. Anything in the stored list that is not a point with numeric x and y is left out, as the web does.
    static func read(_ stored: JSONValue?) -> [Point] {
        guard case .array(let items)? = stored else { return [] }
        return items.compactMap { item in
            guard case .number(let x)? = item["x"], case .number(let y)? = item["y"] else { return nil }
            return Point(x: x, y: y)
        }
    }

    /// How many points may be placed: the question's cap, or one.
    static func limit(_ q: FormQuestion) -> Int { q.maxPoints ?? 1 }

    /// A tap at (`x`, `y`), as fractions: the points after it. A point outside the picture is moved onto its edge.
    static func place(_ q: FormQuestion, _ points: [Point], x: Double, y: Double) -> [Point] {
        let p = Point(x: clamp(x), y: clamp(y))
        let max = limit(q)
        return max <= 1 ? [p] : Array((points + [p]).suffix(max))
    }

    /// Point `index` dragged to (`x`, `y`).
    static func move(_ points: [Point], _ index: Int, x: Double, y: Double) -> [Point] {
        points.enumerated().map { i, p in i == index ? Point(x: clamp(x), y: clamp(y)) : p }
    }

    static func remove(_ points: [Point], _ index: Int) -> [Point] {
        points.enumerated().filter { $0.offset != index }.map(\.element)
    }

    static func undo(_ points: [Point]) -> [Point] { Array(points.dropLast()) }

    /// The points as the answer to store; none is an empty list, as the web's Clear leaves it.
    static func toAnswer(_ points: [Point]) -> JSONValue {
        .array(points.map { .object(["x": .number($0.x), "y": .number($0.y)]) })
    }

    private static func clamp(_ v: Double) -> Double { v.isNaN ? 0 : min(1, max(0, v)) }
}
