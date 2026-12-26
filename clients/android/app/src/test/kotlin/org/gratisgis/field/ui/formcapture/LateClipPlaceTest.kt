// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.formcapture

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.feature.camera.ClipPath
import org.gratisgis.field.feature.camera.PhotoTarget
import org.gratisgis.field.feature.forms.FormSnapshot
import org.gratisgis.field.feature.forms.model.AnswerCodec
import org.gratisgis.field.feature.forms.model.ResponsePath
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Where a late recording goes among the entries of a repeating group once entries were added or removed. */
class LateClipPlaceTest {

  private fun answers(text: String): JsonObject = Json.parseToJsonElement(text).jsonObject

  private fun target(key: String, ids: Map<String, String>) =
    PhotoTarget("c", "dl", "lk", "g", key, entryKeys = ids)

  private val two = """{"visits":[{"note":"one"},{"note":"two"}]}"""

  private fun clips(answers: JsonObject, path: String) = AnswerCodec.toBlobIds(ResponsePath.get(answers, path))

  @Test
  fun theClipGoesIntoItsOwnEntryWhereverThatEntryIsNow() {
    // The recording began in the second entry ("b"). Then the first was removed and another added: the count is the same.
    val stored = answers("""{"visits":[{"note":"two"},{"note":"new"}]}""")
    val r = LateClips.place(stored, mapOf("visits" to listOf("b", "n")), target("visits[1].memo", mapOf("visits" to "b")), "clip")
    r as LateClips.ClipResult.Put
    assertEquals(listOf("clip"), clips(r.answers, "visits[0].memo"))
    assertTrue(clips(r.answers, "visits[1].memo").isEmpty())
  }

  @Test
  fun theClipGoesNowhereWhenItsEntryWasRemoved() {
    val stored = answers("""{"visits":[{"note":"one"},{"note":"new"}]}""")
    val r = LateClips.place(stored, mapOf("visits" to listOf("a", "n")), target("visits[1].memo", mapOf("visits" to "b")), "clip")
    assertEquals(LateClips.ClipResult.Gone, r)
  }

  @Test
  fun storedAnswersWithoutIdsNeverPickAnEntryByGuess() {
    // A draft saved by an older version, open during an update: the entry cannot be proven, so the file is kept.
    val r = LateClips.place(answers(two), emptyMap(), target("visits[1].memo", mapOf("visits" to "b")), "clip")
    assertEquals(LateClips.ClipResult.Unproven, r)
  }

  @Test
  fun idsThatDoNotMatchTheEntriesThereAreAreNotTrusted() {
    val r = LateClips.place(answers(two), mapOf("visits" to listOf("a")), target("visits[1].memo", mapOf("visits" to "b")), "clip")
    assertEquals(LateClips.ClipResult.Unproven, r)
  }

  @Test
  fun anEntryInsideAnEntryIsFoundThroughBothIds() {
    val stored = answers("""{"visits":[{"parts":[{"x":"1"}]},{"parts":[{"x":"2"},{"x":"3"}]}]}""")
    val ids = mapOf("visits" to listOf("v1", "v2"), "visits[0].parts" to listOf("p1"), "visits[1].parts" to listOf("p2", "p3"))
    // It began in visits[1].parts[1] ("v2" then "p3"), and the first visit has since been removed, so that is now visits[0].
    val moved = answers("""{"visits":[{"parts":[{"x":"2"},{"x":"3"}]}]}""")
    val movedIds = mapOf("visits" to listOf("v2"), "visits[0].parts" to listOf("p2", "p3"))
    val key = target("visits[1].parts[1].memo", mapOf("visits" to "v2", "visits[1].parts" to "p3"))
    val r = LateClips.place(moved, movedIds, key, "clip")
    r as LateClips.ClipResult.Put
    assertEquals(listOf("clip"), clips(r.answers, "visits[0].parts[1].memo"))
    // Unmoved, it goes where it began.
    val same = LateClips.place(stored, ids, key, "clip")
    same as LateClips.ClipResult.Put
    assertEquals(listOf("clip"), clips(same.answers, "visits[1].parts[1].memo"))
  }

  @Test
  fun aQuestionOutsideAnyEntryNeedsNoIds() {
    val r = LateClips.place(answers("""{"a":"x"}"""), emptyMap(), target("memo", emptyMap()), "clip")
    r as LateClips.ClipResult.Put
    assertEquals(listOf("clip"), clips(r.answers, "memo"))
  }

  @Test
  fun anOpenFormFindsTheQuestionWhereItsEntryIsNow() {
    val now = answers("""{"visits":[{"note":"two"},{"note":"new"}]}""")
    val ids = mapOf("visits" to listOf("b", "n"))
    assertEquals(ClipPath.At("visits[0].memo"), LateClips.resolveKey(now, ids, "visits[1].memo", mapOf("visits" to "b")))
    assertEquals(ClipPath.Gone, LateClips.resolveKey(now, ids, "visits[1].memo", mapOf("visits" to "zzz")))
    assertEquals(ClipPath.Unproven, LateClips.resolveKey(now, emptyMap(), "visits[1].memo", mapOf("visits" to "b")))
    assertEquals(ClipPath.At("memo"), LateClips.resolveKey(now, emptyMap(), "memo", emptyMap()))
  }

  // A form opened again makes its own ids unless they were stored: those prove nothing about an entry an earlier opening knew.

  private fun snap(text: String, ids: Map<String, List<String>>, fromStorage: Boolean, changed: Boolean = false) =
    FormSnapshot(response = answers(text), entryIds = ids, idsFromStorage = fromStorage, entriesChanged = changed)

  @Test
  fun aFormWithStoredIdsCallsAMissingEntryGone() {
    val t = target("visits[1].memo", mapOf("visits" to "b")).copy(entryCounts = mapOf("visits" to 2))
    val s = snap("""{"visits":[{"note":"a"},{"note":"new"}]}""", mapOf("visits" to listOf("a", "n")), fromStorage = true)
    assertEquals(ClipPath.Gone, LateClips.resolveOpen(s, t))
    val moved = snap("""{"visits":[{"note":"two"},{"note":"new"}]}""", mapOf("visits" to listOf("b", "n")), fromStorage = true)
    assertEquals(ClipPath.At("visits[0].memo"), LateClips.resolveOpen(moved, t))
  }

  @Test
  fun aFormWhoseIdsWereJustMadeNeverCallsAnEntryGone() {
    // The edit was never changed, so nothing was stored: the reopened form's ids are new and "b" is not among them.
    val t = target("visits[1].memo", mapOf("visits" to "b")).copy(entryCounts = mapOf("visits" to 2))
    val s = snap("""{"visits":[{"note":"a"},{"note":"b"}]}""", mapOf("visits" to listOf("x", "y")), fromStorage = false)
    assertEquals("the entry is still there, so it goes in by position", ClipPath.At("visits[1].memo"), LateClips.resolveOpen(s, t))
  }

  @Test
  fun aFormWhoseIdsWereJustMadeKeepsTheFileWhenTheCountDiffersOrAnEntryWasAddedAndRemoved() {
    val t = target("visits[1].memo", mapOf("visits" to "b")).copy(entryCounts = mapOf("visits" to 2))
    val fewer = snap("""{"visits":[{"note":"a"}]}""", mapOf("visits" to listOf("x")), fromStorage = false)
    assertEquals(ClipPath.Unproven, LateClips.resolveOpen(fewer, t))
    // One entry removed and another added in this opening: the count is the same again, and that proves nothing.
    val swapped = snap("""{"visits":[{"note":"a"},{"note":"new"}]}""", mapOf("visits" to listOf("x", "z")), fromStorage = false, changed = true)
    assertEquals(ClipPath.Unproven, LateClips.resolveOpen(swapped, t))
    // A target with ids but no counts cannot be checked by position.
    val noCounts = target("visits[1].memo", mapOf("visits" to "b"))
    assertEquals(ClipPath.Unproven, LateClips.resolveOpen(snap(two, mapOf("visits" to listOf("x", "y")), fromStorage = false), noCounts))
  }

  @Test
  fun aTargetMadeWithoutIdsKeepsItsKeyInTheOpenForm() {
    val t = target("visits[1].memo", emptyMap())
    assertEquals(ClipPath.At("visits[1].memo"), LateClips.resolveOpen(snap(two, emptyMap(), fromStorage = false), t))
  }
}
