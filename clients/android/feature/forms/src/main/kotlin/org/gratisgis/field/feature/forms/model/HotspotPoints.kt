// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.model

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull

/**
 * An image hotspot's answer, as the web keeps it: a list of `{x, y}`, each a fraction (0 to 1) of the picture's width and
 * height. One point (the question allows one): a tap replaces it. More: a tap adds a point, and past the limit the
 * oldest points go, so the numbers shift. The web's Clear stores an empty list, and so does this. Nothing here depends on
 * the picture having loaded.
 */
object HotspotPoints {
  data class Point(val x: Double, val y: Double)

  /** The points held now. Anything in the stored list that is not a point with numeric x and y is left out, as the web does. */
  fun read(stored: JsonElement?): List<Point> =
    (stored as? JsonArray).orEmpty().mapNotNull { el ->
      val o = el as? JsonObject ?: return@mapNotNull null
      val x = number(o["x"]) ?: return@mapNotNull null
      val y = number(o["y"]) ?: return@mapNotNull null
      Point(x, y)
    }

  /** How many points may be placed: the question's cap, or one. */
  fun limit(q: FormQuestion): Int = q.maxPoints ?: 1

  /** A tap at ([x], [y]), as fractions: the points after it. A point outside the picture is moved onto its edge. */
  fun place(q: FormQuestion, points: List<Point>, x: Double, y: Double): List<Point> {
    val p = Point(clamp(x), clamp(y))
    val max = limit(q)
    return if (max <= 1) listOf(p) else (points + p).takeLast(max)
  }

  /** Point [index] dragged to ([x], [y]). */
  fun move(points: List<Point>, index: Int, x: Double, y: Double): List<Point> =
    points.mapIndexed { i, p -> if (i == index) Point(clamp(x), clamp(y)) else p }

  fun remove(points: List<Point>, index: Int): List<Point> = points.filterIndexed { i, _ -> i != index }

  fun undo(points: List<Point>): List<Point> = points.dropLast(1)

  /** The points as the answer to store; none is an empty list, as the web's Clear leaves it. */
  fun toAnswer(points: List<Point>): JsonElement =
    JsonArray(points.map { JsonObject(mapOf("x" to JsonPrimitive(it.x), "y" to JsonPrimitive(it.y))) })

  private fun clamp(v: Double): Double = if (v.isNaN()) 0.0 else v.coerceIn(0.0, 1.0)

  private fun number(el: JsonElement?): Double? = (el as? JsonPrimitive)?.takeIf { !it.isString }?.doubleOrNull
}
