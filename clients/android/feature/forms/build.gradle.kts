// SPDX-License-Identifier: AGPL-3.0-or-later
// :feature:forms: Owned by F1: Compose question renderers driven by the engine, no decision logic.
// Must not depend on :feature:camera. The photo question takes onTakePhoto(questionKey)
// and blob ids as plain parameters; :app wires them to the camera lane.
plugins {
  alias(libs.plugins.android.library)
  alias(libs.plugins.compose.compiler)
}

android {
  namespace = "org.gratisgis.field.feature.forms"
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
  buildFeatures {
    compose = true
  }
}

kotlin {
  jvmToolchain(17)
}

dependencies {
  api(project(":core:engine"))
  implementation(project(":core:design"))
  api(libs.kotlinx.serialization.json)
  implementation(libs.kotlinx.coroutines.android)
  val composeBom = platform(libs.androidx.compose.bom)
  implementation(composeBom)
  implementation(libs.androidx.compose.ui)
  implementation(libs.androidx.compose.material3)
  implementation(libs.androidx.activity.compose)
  implementation(libs.androidx.lifecycle.runtime.compose)
  implementation(libs.androidx.core.ktx)

  testImplementation(libs.junit)
  testImplementation(libs.kotlinx.coroutines.test)
}
