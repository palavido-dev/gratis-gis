// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import org.gratisgis.field.feature.forms.model.EntryIds
import kotlinx.serialization.json.JsonObject
import org.gratisgis.field.feature.forms.QuestionState

/**
 * What an edit changes, as the properties of the update to queue.
 *
 * A cleared or newly hidden answer is not in the submitted properties at
 * all (an empty answer removes its key), so a diff of the submitted keys
 * alone never sees it. Every form answer the record had that is now gone
 * goes in as an explicit null. The server merges the update over the row,
 * so a null is what blanks the value there.
 */
object EditDiff {

  /**
   * [original] is the record as the form opened (without service columns),
   * [submitted] what the form now holds. [isAnswer] says whether a key is a
   * form question (columns the form does not show are never touched) and
   * [isFiles] whether it holds files, which are saved a different way.
   */
  fun changed(
    original: JsonObject,
    submitted: JsonObject,
    isAnswer: (String) -> Boolean,
    isFiles: (String) -> Boolean = { false },
  ): JsonObject {
    val out = LinkedHashMap<String, JsonElement>()
    for ((k, v) in submitted) {
      if (k.startsWith("_")) continue
      if (original[k] != v) out[k] = v
    }
    for ((k, old) in original) {
      if (k.startsWith("_") || k in submitted) continue
      if (!isAnswer(k) || isFiles(k)) continue
      if (old is JsonNull) continue
      out[k] = JsonNull
    }
    return JsonObject(out)
  }

  /**
   * [changed] for a form whose repeating groups' entries carry the phone's own ids (`_eid`): an id alone is never a
   * change, so both sides are compared without them. What comes back keeps the ids (a file held for an entry is placed
   * by its id when the update is sent). A group that got a new file is in it whole, since the file changes no answer
   * the comparison can see.
   */
  fun changedWithEntryIds(
    original: JsonObject,
    submitted: JsonObject,
    groupsWithNewFiles: Set<String>,
    isAnswer: (String) -> Boolean,
    isFiles: (String) -> Boolean = { false },
  ): JsonObject {
    val diff = changed(EntryIds.strip(original), EntryIds.strip(submitted), isAnswer, isFiles)
    val out = LinkedHashMap<String, JsonElement>()
    for ((k, v) in diff) out[k] = if (v is JsonNull) v else submitted[k] ?: v
    for (g in groupsWithNewFiles) submitted[g]?.let { out[g] = it }
    return JsonObject(out)
  }

  /**
   * Which keys may be nulled: form questions that were visible when the form
   * opened. A value that was already hidden then (a stale answer to a
   * question its condition had switched off) is not the person's to clear,
   * and the submit prunes it, so it must not read as cleared.
   */
  fun nullable(isQuestion: (String) -> Boolean, statesAtOpen: Map<String, QuestionState>): (String) -> Boolean =
    { key -> isQuestion(key) && statesAtOpen[key]?.visible != false }
}
