// SPDX-License-Identifier: AGPL-3.0-or-later
// :feature:capture: Owned by M2: placing a point, line or polygon with the
// reticle, the GPS and fix averaging, and the GPS banner (screens 1d, 1e).
plugins {
  alias(libs.plugins.android.library)
  alias(libs.plugins.compose.compiler)
}

android {
  namespace = "org.gratisgis.field.feature.capture"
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
  api(project(":core:location"))
  implementation(project(":core:design"))
  implementation(project(":core:engine"))
  // The sketch overlay, the camera centre and `LatLon` live with the map.
  implementation(project(":feature:map"))
  api(libs.kotlinx.serialization.json)
  implementation(libs.kotlinx.coroutines.android)
  implementation(libs.androidx.activity.compose)
  implementation(libs.androidx.lifecycle.runtime.compose)
  implementation(libs.androidx.lifecycle.viewmodel.compose)
  val composeBom = platform(libs.androidx.compose.bom)
  implementation(composeBom)
  implementation(libs.androidx.compose.ui)
  implementation(libs.androidx.compose.material3)

  testImplementation(libs.junit)
  testImplementation(libs.kotlinx.coroutines.test)
}
