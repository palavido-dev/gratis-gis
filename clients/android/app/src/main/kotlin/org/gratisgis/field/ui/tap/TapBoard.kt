// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.tap

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonObject

/** One tap button of a collection's board (`tapButtons.buttons[]`, packages/shared-types/src/tap-buttons.ts). */
data class TapButton(
  val id: String,
  val label: String,
  /** `#rrggbb`, or null for the app's accent. */
  val color: String?,
  val large: Boolean,
  val dataLayerId: String,
  val layerKey: String,
  /** Field name to preset value, as the engine's `tap.build` reads it. */
  val values: JsonObject,
  /** The button wants the map to confirm the spot (#1813); until that is built the tap saves at once. */
  val confirmOnMap: Boolean,
)

/**
 * The collection's tap board, read from its `data` JSON. Reading only; the portal checks the board when the
 * owner saves it and the engine's `tap.validate` is the shared rule. A button this cannot read is left out
 * rather than breaking the board, so a newer portal never blanks Tap mode on an older app.
 */
object TapBoard {
  /** The board's buttons, in the owner's order. Empty when the collection has none. */
  fun buttons(dataJson: String?): List<TapButton> {
    if (dataJson.isNullOrBlank()) return emptyList()
    val data = runCatching { Json.parseToJsonElement(dataJson).jsonObject }.getOrNull() ?: return emptyList()
    return buttons(data)
  }

  fun buttons(data: JsonObject?): List<TapButton> {
    val board = data?.get("tapButtons") as? JsonObject ?: return emptyList()
    val list = board["buttons"] as? JsonArray ?: return emptyList()
    return list.mapNotNull { el ->
      val o = el as? JsonObject ?: return@mapNotNull null
      fun text(k: String) = (o[k] as? JsonPrimitive)?.takeIf { it.isString }?.content
      val id = text("id")?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
      val label = text("label")?.trim()?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
      val layer = text("dataLayerId")?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
      TapButton(
        id = id,
        label = label,
        color = text("color")?.takeIf { COLOR.matches(it) },
        large = text("size") == "large",
        dataLayerId = layer,
        layerKey = text("layerKey").orEmpty(),
        values = o["values"] as? JsonObject ?: JsonObject(emptyMap()),
        confirmOnMap = (o["confirmOnMap"] as? JsonPrimitive)?.booleanOrNull == true,
      )
    }
  }

  /** True when the owner chose to open the collection on Tap mode and the board has a button to show. */
  fun opensOnTap(dataJson: String?): Boolean {
    if (dataJson.isNullOrBlank()) return false
    val data = runCatching { Json.parseToJsonElement(dataJson).jsonObject }.getOrNull() ?: return false
    return opensOnTap(data)
  }

  fun opensOnTap(data: JsonObject?): Boolean {
    val board = data?.get("tapButtons") as? JsonObject ?: return false
    val flag = (board["defaultView"] as? JsonPrimitive)?.booleanOrNull == true
    return flag && buttons(data).isNotEmpty()
  }

  private val COLOR = Regex("^#[0-9a-fA-F]{6}$")
}
