// SPDX-License-Identifier: AGPL-3.0-or-later
// :core:testing: the fixture portal (a Ktor MockEngine serving recorded
// JSON), fake sign-in tokens and the screenshot helper. Used by JVM unit
// tests and by the emulator tests in every module. Nothing here ships in
// the APK: consumers add it as testImplementation / androidTestImplementation.
plugins {
  alias(libs.plugins.android.library)
  alias(libs.plugins.kotlin.serialization)
}

android {
  namespace = "org.gratisgis.field.core.testing"
  // API 37.2: required by AndroidX, QuickJS, and OkHttp AAR metadata. minSdk stays 28.
  compileSdk {
    version = release(37) {
      minorApiLevel = 2
    }
  }
  defaultConfig {
    minSdk = 28
  }
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }
}

kotlin {
  jvmToolchain(17)
}

dependencies {
  api(project(":core:network"))
  api(project(":feature:auth"))
  api(libs.ktor.client.mock)
  api(libs.kotlinx.serialization.json)
  implementation(libs.androidx.test.core)

  testImplementation(libs.junit)
  testImplementation(libs.kotlinx.coroutines.test)
}
