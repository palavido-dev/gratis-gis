// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.about

/**
 * A third-party component shipped in the app, with the notice its license asks for. Names and license
 * names are not translated. The full license text of each is shown when its row is tapped.
 *
 * [modules] are Maven coordinate prefixes ("group:artifact" or just "group:") of the runtime libraries
 * this notice covers, taken from `gradle/libs.versions.toml`. A unit test fails when a runtime library
 * is covered by none of them, so a new dependency cannot ship without a notice.
 */
data class Acknowledgement(
  val name: String,
  val license: String,
  val notice: String,
  val text: String,
  val modules: List<String> = emptyList(),
)

object Acknowledgements {
  val all: List<Acknowledgement> = listOf(
    Acknowledgement(
      "AndroidX and Jetpack Compose", "Apache-2.0", "Copyright The Android Open Source Project",
      LicenseTexts.apache2, listOf("androidx."),
    ),
    Acknowledgement(
      "Kotlin coroutines and serialization", "Apache-2.0", "Copyright JetBrains s.r.o. and Kotlin Programming Language contributors",
      LicenseTexts.apache2, listOf("org.jetbrains.kotlinx:"),
    ),
    Acknowledgement(
      "Ktor", "Apache-2.0", "Copyright JetBrains s.r.o. and contributors",
      LicenseTexts.apache2, listOf("io.ktor:"),
    ),
    Acknowledgement(
      "OkHttp", "Apache-2.0", "Copyright Square, Inc.",
      LicenseTexts.apache2, listOf("com.squareup.okhttp3:"),
    ),
    Acknowledgement(
      "ZXing", "Apache-2.0", "Copyright ZXing authors",
      LicenseTexts.apache2, listOf("com.google.zxing:"),
    ),
    Acknowledgement(
      "quickjs-kt", "Apache-2.0", "Copyright dokar3 and contributors",
      LicenseTexts.apache2, listOf("io.github.dokar3:"),
    ),
    Acknowledgement(
      "QuickJS", "MIT", "Copyright (c) 2017-2021 Fabrice Bellard, Charlie Gordon",
      LicenseTexts.quickjs,
    ),
    Acknowledgement(
      "MapLibre Native for Android", "BSD-2-Clause", "Copyright (c) 2021 MapLibre contributors",
      LicenseTexts.maplibre, listOf("org.maplibre.gl:"),
    ),
    Acknowledgement(
      "re2js", "MIT", "Copyright (c) 2023 Oleksii Vasyliev",
      LicenseTexts.re2js,
    ),
    Acknowledgement(
      "Lucide icons", "ISC", "Copyright (c) Lucide Icons and Contributors; portions (c) Cole Bemis (Feather, MIT)",
      LicenseTexts.lucide,
    ),
  )

  /** The notice that covers a runtime library given as "group:artifact", or null when none does. */
  fun coveringModule(module: String): Acknowledgement? = all.firstOrNull { a -> a.modules.any { module.startsWith(it) } }

  const val SOURCE_URL = "https://github.com/palavido-dev/gratis-gis"
}
