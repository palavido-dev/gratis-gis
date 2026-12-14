// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.engine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The form conformance cases (`packages/form-schema/conformance/cases`)
 * run through the field engine bundle in QuickJS on the emulator.
 *
 * Each case holds a form, a response and the answers the TypeScript
 * implementation gave: which questions are visible and required, the
 * response after calculations, and the validation violations. The web
 * suite checks the TypeScript against the files; this checks the
 * bundle as the phone runs it. Two JavaScript engines giving different
 * answers for one form (case mapping, number printing, string length)
 * is a field crew seeing a different form than the office designed.
 * This is the Play gate in docs/mobile-field-app.md.
 */
@RunWith(AndroidJUnit4::class)
class ConformanceTest {

  private val instrumentation = InstrumentationRegistry.getInstrumentation()

  /** The cases are assets of the test APK, under `cases/`. */
  private fun caseFiles(): List<String> =
    instrumentation.context.assets.list("cases").orEmpty().filter { it.endsWith(".json") }.sorted()

  private fun readCase(file: String): JsonObject {
    val text = instrumentation.context.assets.open("cases/$file")
      .bufferedReader(Charsets.UTF_8).use { it.readText() }
    return Json.parseToJsonElement(text).jsonObject
  }

  @Test
  fun everyCaseGivesTheRecordedAnswers() = runBlocking<Unit> {
    val files = caseFiles()
    assertTrue("expected at least 20 cases, found ${files.size}", files.size >= 20)
    val failures = mutableListOf<String>()
    FieldEngine.loadFromAssets(instrumentation.targetContext).use { engine ->
      for (file in files) {
        val case = readCase(file)
        val lines = mutableListOf<String>()
        val actual = Conformance.evaluate(
          engine,
          case.getValue("form"),
          case.getValue("response"),
        )
        Conformance.diff("expected", case.getValue("expected"), actual, lines)
        if (lines.isNotEmpty()) {
          failures += "$file:\n  " + lines.joinToString("\n  ")
        }
      }
    }
    if (failures.isNotEmpty()) {
      fail("${failures.size} of ${files.size} cases differ from the recorded answers:\n" + failures.joinToString("\n"))
    }
  }

  /** The feature cases are assets of the test APK, under `feature-cases/`. */
  private fun featureCaseFiles(): List<String> =
    instrumentation.context.assets.list("feature-cases").orEmpty().filter { it.endsWith(".json") }.sorted()

  /**
   * `feature.validate` cases (`conformance/feature-cases`): a layer
   * schema and attributes in, the accepted/refused answer, the violations
   * and the coerced value out. Text to number, text to boolean, dates,
   * domains and string length are where QuickJS could differ from the
   * server's V8.
   */
  @Test
  fun everyFeatureCaseGivesTheRecordedAnswer() = runBlocking<Unit> {
    val files = featureCaseFiles()
    assertTrue("expected at least 8 feature cases, found ${files.size}", files.size >= 8)
    val failures = mutableListOf<String>()
    FieldEngine.loadFromAssets(instrumentation.targetContext).use { engine ->
      for (file in files) {
        val text = instrumentation.context.assets.open("feature-cases/$file")
          .bufferedReader(Charsets.UTF_8).use { it.readText() }
        val case = Json.parseToJsonElement(text).jsonObject
        // A case may name its own function and arguments (`call`, `args`), as the layer rules cases do.
        val callName = case["call"]?.jsonPrimitive?.content ?: "feature.validate"
        val args = case["args"]?.jsonObject ?: buildJsonObject {
          put("fields", case.getValue("fields"))
          put("properties", case.getValue("properties"))
          case["options"]?.let { put("options", it) }
        }
        val result = when (val r = engine.call(callName, args)) {
          is CallResult.Ok -> r.result
          is CallResult.Error -> throw AssertionError("$file: $callName failed: ${r.code}: ${r.message}")
        }
        val lines = mutableListOf<String>()
        Conformance.diff("expected", case.getValue("expected"), result, lines)
        if (lines.isNotEmpty()) failures += "$file:\n  " + lines.joinToString("\n  ")
      }
    }
    if (failures.isNotEmpty()) {
      fail("${failures.size} of ${files.size} feature cases differ from the recorded answers:\n" + failures.joinToString("\n"))
    }
  }

  @Test
  fun aDeliberatelyBrokenCaseFails() = runBlocking<Unit> {
    val case = readCase("calculate-arithmetic.json")
    val expected = case.getValue("expected").jsonObject
    val calculated = expected.getValue("calculated").jsonObject
    // The same case with one answer changed: the comparison must notice.
    val broken = JsonObject(
      expected + ("calculated" to JsonObject(calculated + ("sum" to JsonPrimitive(11)))),
    )
    FieldEngine.loadFromAssets(instrumentation.targetContext).use { engine ->
      val actual = Conformance.evaluate(engine, case.getValue("form"), case.getValue("response"))
      val intact = mutableListOf<String>()
      Conformance.diff("expected", expected, actual, intact)
      assertEquals(emptyList<String>(), intact)
      val lines = mutableListOf<String>()
      Conformance.diff("expected", broken, actual, lines)
      assertEquals(1, lines.size)
      assertTrue(lines[0], lines[0].startsWith("expected.calculated.sum"))
    }
  }

  @Test
  fun theEngineIsNotOlderThanTheCasesRequire() = runBlocking<Unit> {
    val lockText = instrumentation.context.assets.open("cases.lock.json")
      .bufferedReader(Charsets.UTF_8).use { it.readText() }
    val lockVersion = Json.parseToJsonElement(lockText).jsonObject
      .getValue("engineVersion").jsonPrimitive.content.toInt()
    val featureLockText = instrumentation.context.assets.open("feature-cases.lock.json")
      .bufferedReader(Charsets.UTF_8).use { it.readText() }
    val featureLockVersion = Json.parseToJsonElement(featureLockText).jsonObject
      .getValue("engineVersion").jsonPrimitive.content.toInt()
    FieldEngine.loadFromAssets(instrumentation.targetContext).use { engine ->
      assertTrue(
        "the cases were frozen at engine version $lockVersion but the bundle is ${engine.info.engineVersion}",
        engine.info.engineVersion >= lockVersion,
      )
      assertTrue(
        "the feature cases were frozen at engine version $featureLockVersion but the bundle is ${engine.info.engineVersion}",
        engine.info.engineVersion >= featureLockVersion,
      )
    }
  }
}

/**
 * Runs one case's form and response through the bundle and gathers the
 * four answers a case records. Nothing here decides anything: it calls
 * `form.state`, `form.applyCalculations` and `form.validate` and
 * reshapes what they return, the same way the TypeScript spec does.
 */
internal object Conformance {

  suspend fun evaluate(engine: FieldEngine, form: JsonElement, response: JsonElement): JsonObject {
    val args = buildJsonObject {
      put("form", form)
      put("response", response)
    }
    val state = ok(engine.call("form.state", args), "form.state").jsonObject
    val calculated = ok(engine.call("form.applyCalculations", args), "form.applyCalculations")
    val validation = ok(engine.call("form.validate", args), "form.validate").jsonObject

    val visible = mutableMapOf<String, JsonElement>()
    val required = mutableMapOf<String, JsonElement>()
    for (q in state.getValue("questions").jsonArray) {
      val o = q.jsonObject
      val path = o.getValue("path").jsonPrimitive.content
      visible[path] = o.getValue("visible")
      required[path] = o.getValue("required")
    }
    val violations = validation.getValue("errors").jsonArray.map { e ->
      buildJsonObject {
        put("questionId", e.jsonObject.getValue("questionId"))
        put("message", e.jsonObject.getValue("message"))
      }
    }
    return JsonObject(
      mapOf(
        "visible" to JsonObject(visible),
        "required" to JsonObject(required),
        "calculated" to calculated,
        "violations" to JsonArray(violations),
      ),
    )
  }

  private fun ok(result: CallResult, name: String): JsonElement = when (result) {
    is CallResult.Ok -> result.result
    is CallResult.Error -> throw AssertionError("$name failed: ${result.code}: ${result.message}")
  }

  /**
   * Differences between the recorded answer and the bundle's, as one
   * line each. Numbers compare as doubles, so `1` and `1.0` agree (and
   * integers above 2^53 would too; no case has one); a missing key and a
   * null do not.
   */
  fun diff(path: String, want: JsonElement?, got: JsonElement?, out: MutableList<String>) {
    when {
      want is JsonObject && got is JsonObject ->
        for (k in (want.keys + got.keys).toSortedSet()) diff("$path.$k", want[k], got[k], out)
      want is JsonArray && got is JsonArray ->
        if (want.size != got.size) {
          out += "$path: expected ${want.size} items, got ${got.size}: expected $want, got $got"
        } else {
          for (i in want.indices) diff("$path[$i]", want[i], got[i], out)
        }
      want is JsonPrimitive && got is JsonPrimitive && samePrimitive(want, got) -> Unit
      else -> out += "$path: expected $want, got $got"
    }
  }

  private fun samePrimitive(a: JsonPrimitive, b: JsonPrimitive): Boolean {
    if (a is JsonNull || b is JsonNull) return a is JsonNull && b is JsonNull
    if (a.isString != b.isString) return false
    if (a.isString) return a.content == b.content
    val x = a.content.toDoubleOrNull()
    val y = b.content.toDoubleOrNull()
    return if (x != null && y != null) x == y else a.content == b.content
  }
}
