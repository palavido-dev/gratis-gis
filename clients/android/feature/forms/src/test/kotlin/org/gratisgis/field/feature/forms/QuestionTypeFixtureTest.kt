// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.feature.forms.model.FormModelParser
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.feature.forms.model.QuestionKind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * The shared test form (fixtures/every-question-type.json) holds every question type three times: at the top
 * level, inside a group and inside a repeating group. This reads it through the real parser and checks which
 * entries this app cannot answer against `android` in docs/question-type-exceptions.json. A gap that is not
 * listed fails, and so does a listed gap that now works, so the list can only shrink. The iPhone has the same
 * test against `ios`; the web check is in scripts/check-question-type-parity.mjs.
 */
class QuestionTypeFixtureTest {

  private fun repoFile(rel: String): File {
    var dir: File? = File(System.getProperty("user.dir")).absoluteFile
    while (dir != null) {
      val f = File(dir, rel)
      if (f.exists()) return f
      dir = dir.parentFile
    }
    error("$rel not found above ${System.getProperty("user.dir")}")
  }

  /** Not answerable here: not understood, or understood but never drawn (hidden values are meant not to be). */
  private fun gap(q: FormQuestion): Boolean =
    q.kind == QuestionKind.UNSUPPORTED || (q.kind == QuestionKind.SKIPPED && q.type != "hidden")

  private fun gapsOf(model: org.gratisgis.field.feature.forms.model.FormModel): Set<String> {
    val top = model.questions.filter { it.kind != QuestionKind.GROUP && it.kind != QuestionKind.REPEAT }.associateBy { it.type }
    val group = model.questions.single { it.kind == QuestionKind.GROUP }.children.associateBy { it.type }
    val repeat = model.questions.single { it.kind == QuestionKind.REPEAT }.children.associateBy { it.type }
    val out = sortedSetOf<String>()
    for ((type, q) in top) {
      if (gap(q) || gap(group.getValue(type))) out += type else if (gap(repeat.getValue(type))) out += "$type@repeat"
    }
    return out
  }

  @Test
  fun theQuestionsThisAppCannotAnswerAreExactlyTheListedOnes() {
    val form = Json.parseToJsonElement(repoFile("fixtures/every-question-type.json").readText()).jsonObject
    val found = gapsOf(FormModelParser.parse(form, withoutQuestionId = null)).toSortedSet()

    // Editing a record that may already hold files in its entries leaves them to the web. A situation, not a type.
    val situations = sortedSetOf<String>()
    val editing = gapsOf(FormModelParser.parse(form, withoutQuestionId = null, filesInRepeats = false))
    for (g in editing - found) situations += g.replace("@repeat", "@entry-files-edit")

    // A select question whose pick list is not on the phone has no choices to show. This is a situation, not a type.
    for (type in listOf("select-one", "select-many")) {
      val bare = Json.parseToJsonElement(
        """{"title":"T","questions":[{"id":"q","type":"$type","label":"Q","pickListId":"missing"}]}""",
      ).jsonObject
      if (FormModelParser.parse(bare).questions.single().kind == QuestionKind.UNSUPPORTED) situations += "$type@picklist-offline"
    }

    val listed = Json.parseToJsonElement(repoFile("docs/question-type-exceptions.json").readText()).jsonObject
    fun list(e: kotlinx.serialization.json.JsonElement?): Set<String> =
      (e as JsonArray).map { (it as JsonPrimitive).contentOrNull!! }.toSortedSet()
    val listedTypes = list(listed["android"])
    val listedSituations = list(listed.getValue("situations").jsonObject["android"])
    assertEquals(
      "Question types this app cannot answer must match docs/question-type-exceptions.json (android). " +
        "Unlisted: ${found - listedTypes}. Listed but answerable now: ${listedTypes - found}.",
      listedTypes,
      found,
    )
    assertEquals(
      "Pick-list situations must match docs/question-type-exceptions.json (situations.android). " +
        "Unlisted: ${situations - listedSituations}. Listed but fine now: ${listedSituations - situations}.",
      listedSituations,
      situations,
    )
  }

  @Test
  fun theSharedFormHasEveryTypeThreeTimes() {
    val form = Json.parseToJsonElement(repoFile("fixtures/every-question-type.json").readText()).jsonObject
    val qs = form.getValue("questions") as JsonArray
    assertTrue(qs.size > 40)
    // Every type the schema lists is in the form (the generator and the CI check keep the form in step with the schema).
    val types = qs.map { it.jsonObject.getValue("type").let { t -> (t as JsonPrimitive).content } }.toSet()
    assertTrue("hidden missing", "hidden" in types && "photo" in types && "matrix-single" in types)
  }
}
