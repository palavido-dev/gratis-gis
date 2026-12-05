// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonObject

/** The collection owner's GPS accuracy requirement (plan/gps-accuracy-contract.md, section 1). */
object GpsRequirement {
  const val MIN_M = 0.1
  const val MAX_M = 1000.0

  /** `gpsAccuracy.requiredM` from a collection's `data` JSON, or null when absent, null or out of range. */
  fun requiredM(dataJson: String?): Double? {
    if (dataJson.isNullOrBlank()) return null
    val obj = runCatching { Json.parseToJsonElement(dataJson).jsonObject }.getOrNull() ?: return null
    return fromObject(obj)
  }

  fun fromObject(data: JsonObject?): Double? {
    val block = data?.get("gpsAccuracy") as? JsonObject ?: return null
    val v = (block["requiredM"] as? JsonPrimitive)?.takeIf { !it.isString }?.doubleOrNull ?: return null
    return if (v in MIN_M..MAX_M) v else null
  }
}
