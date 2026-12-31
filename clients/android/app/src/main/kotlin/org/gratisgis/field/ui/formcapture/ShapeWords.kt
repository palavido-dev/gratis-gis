// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.formcapture

import android.content.res.Resources
import kotlinx.serialization.json.JsonElement
import org.gratisgis.field.R
import org.gratisgis.field.feature.capture.BufferAnswer
import org.gratisgis.field.feature.capture.RouteAnswer
import org.gratisgis.field.feature.capture.PickAnswer
import org.gratisgis.field.feature.capture.ShapeAnswer

/** A path, area or area buffer answer in words: "12 points, 124 m", in the person's language and units. */
object ShapeWords {
  /** The words for [answer] of a question of [type], or null when it holds no shape this phone can read. */
  fun describe(resources: Resources, type: String, answer: JsonElement?): String? {
    if (type == "pick-feature") {
      val pick = PickAnswer.read(answer) ?: return null
      return resources.getString(if (pick.unavailable) R.string.pick_gone else R.string.pick_words)
    }
    if (type == "route") {
      val route = RouteAnswer.read(answer) ?: return null
      val length = RouteAnswer.length(route.road?.meters ?: RouteAnswer.straightMeters(route.stops))
      return resources.getString(R.string.route_words, route.stops.size) + ", " + length
    }
    if (type == "area-buffer") {
      val buffer = BufferAnswer.read(answer) ?: return null
      return resources.getString(R.string.buffer_words, BufferAnswer.about(buffer.meters))
    }
    val kind = ShapeAnswer.kindOf(type) ?: return null
    val points = ShapeAnswer.vertices(kind, answer)
    if (points.isEmpty()) return null
    val count = resources.getQuantityString(R.plurals.shape_points, points.size, points.size)
    return ShapeAnswer.measure(kind, points)?.let { "$count, $it" } ?: count
  }
}
