// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.about

import java.io.File
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Every library the app ships needs a notice on the About screen. This reads the version catalog and every
 * module's build file, takes the libraries that reach the app (implementation and api, not test or debug
 * only), and fails for any that no notice covers. Add the notice to [Acknowledgements] with the library.
 */
class AcknowledgementsTest {
  private fun androidRoot(): File {
    var dir: File? = File("").absoluteFile
    while (dir != null) {
      if (File(dir, "gradle/libs.versions.toml").isFile) return dir
      dir = dir.parentFile
    }
    error("gradle/libs.versions.toml not found above ${File("").absolutePath}")
  }

  /** catalog accessor ("androidx.core.ktx") to Maven coordinate ("androidx.core:core-ktx"). */
  private fun catalog(root: File): Map<String, String> {
    val out = linkedMapOf<String, String>()
    var inLibraries = false
    for (raw in File(root, "gradle/libs.versions.toml").readLines()) {
      val line = raw.trim()
      if (line.startsWith("[")) { inLibraries = line == "[libraries]"; continue }
      if (!inLibraries || line.isEmpty() || line.startsWith("#")) continue
      val key = line.substringBefore("=").trim()
      val module = Regex("""module\s*=\s*"([^"]+)"""").find(line)?.groupValues?.get(1)
        ?: Regex("""group\s*=\s*"([^"]+)"\s*,\s*name\s*=\s*"([^"]+)"""").find(line)?.let { "${it.groupValues[1]}:${it.groupValues[2]}" }
        ?: continue
      out[key.replace('-', '.')] = module
    }
    return out
  }

  private fun buildFiles(root: File): List<File> =
    root.walkTopDown().onEnter { it.name != "build" && it.name != ".gradle" && !it.name.startsWith(".") }
      .filter { it.name == "build.gradle.kts" }.toList()

  /** Catalog accessors that a build file puts on the app's runtime path. */
  private fun runtimeAccessors(root: File): Set<String> {
    val use = Regex("""^\s*(?:implementation|api|runtimeOnly)\(\s*(?:platform\(\s*)?libs\.([A-Za-z0-9.]+)""")
    return buildFiles(root).flatMap { f -> f.readLines().mapNotNull { use.find(it)?.groupValues?.get(1) } }.toSet()
  }

  @Test
  fun `every runtime library has a notice`() {
    val root = androidRoot()
    val catalog = catalog(root)
    val accessors = runtimeAccessors(root)
    assertTrue("no runtime libraries found: the test is not reading the build files", accessors.size > 10)
    val missing = accessors.mapNotNull { accessor ->
      val module = catalog[accessor] ?: error("libs.$accessor is not in the version catalog")
      if (Acknowledgements.coveringModule(module) == null) "$accessor ($module)" else null
    }
    assertTrue("These runtime libraries have no notice in Acknowledgements.kt: $missing", missing.isEmpty())
  }

  /**
   * Libraries that reach the app only through the ones above, from `./gradlew :app:dependencies
   * --configuration releaseRuntimeClasspath`. Gradle is not run inside a unit test, so this list is kept by hand:
   * when a library update brings in a new one, add it here and give it a notice.
   */
  private val transitiveRuntime = listOf(
    "org.jetbrains.kotlin:kotlin-stdlib",
    "org.jetbrains:annotations",
    "com.squareup.okio:okio",
    "com.google.guava:listenablefuture",
    "com.google.code.gson:gson",
    "com.jakewharton.timber:timber",
    "org.maplibre.gl:android-sdk-geojson",
    "org.maplibre.gl:android-sdk-turf",
    "org.maplibre.gl:maplibre-android-gestures",
    "androidx.annotation:annotation",
    "androidx.fragment:fragment",
    "androidx.interpolator:interpolator",
    "org.jetbrains.kotlinx:kotlinx-coroutines-core",
  )

  @Test
  fun `every library that reaches the app through another has a notice`() {
    val missing = transitiveRuntime.filter { Acknowledgements.coveringModule(it) == null }
    assertTrue("These libraries have no notice in Acknowledgements.kt: $missing", missing.isEmpty())
  }

  @Test
  fun `a notice with its text in a file points at a file that is there`() {
    val root = androidRoot()
    for (a in Acknowledgements.all.filter { it.asset != null }) {
      val f = File(root, "app/src/main/assets/${a.asset}")
      assertTrue("${a.name}: ${f.path} is missing", f.isFile && f.length() > 1000)
    }
  }

  @Test
  fun `the catalog reader finds what the build uses`() {
    val root = androidRoot()
    val catalog = catalog(root)
    assertTrue(catalog["maplibre.android"] == "org.maplibre.gl:android-sdk")
    assertTrue(catalog["androidx.core.ktx"] == "androidx.core:core-ktx")
  }

  @Test
  fun `every notice names its license and carries its text`() {
    for (a in Acknowledgements.all) {
      assertTrue("${a.name} has no license name", a.license.isNotBlank())
      assertTrue("${a.name} has no copyright line", a.notice.isNotBlank())
      assertTrue("${a.name} has no license text", a.text != null || a.asset != null)
      if (a.text != null) assertTrue("${a.name} license text is too short", a.text.length > 200)
    }
  }
}
