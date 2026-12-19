// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json

/** A portal this phone has signed in to before, kept so a person who works for several can switch in one tap. */
@Serializable
data class SavedPortal(
  val url: String,
  val name: String? = null,
  /** The account last signed in here, shown on the card. */
  val username: String? = null,
  val lastUsed: Long = 0,
)

/** The list of [SavedPortal]s, newest first. Pure, so it is tested without a phone. Holds no secrets: sessions are not kept. */
object SavedPortals {
  const val MAX = 12
  private val json = Json { ignoreUnknownKeys = true }

  fun key(url: String): String = url.trim().trimEnd('/').lowercase()

  /** Adds or refreshes the portal at [url] and moves it to the top. */
  fun remember(list: List<SavedPortal>, url: String, name: String?, username: String?, now: Long): List<SavedPortal> {
    val clean = url.trim().trimEnd('/')
    if (clean.isEmpty()) return list
    val old = list.firstOrNull { key(it.url) == key(clean) }
    val entry = SavedPortal(clean, name ?: old?.name, username ?: old?.username, now)
    return (listOf(entry) + list.filter { key(it.url) != key(clean) }).take(MAX)
  }

  fun forget(list: List<SavedPortal>, url: String): List<SavedPortal> = list.filter { key(it.url) != key(url) }

  fun encode(list: List<SavedPortal>): String = json.encodeToString(ListSerializer(SavedPortal.serializer()), list)

  fun decode(text: String?): List<SavedPortal> =
    text?.let { runCatching { json.decodeFromString(ListSerializer(SavedPortal.serializer()), it) }.getOrNull() } ?: emptyList()
}
