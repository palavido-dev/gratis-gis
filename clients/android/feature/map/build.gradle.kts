// SPDX-License-Identifier: AGPL-3.0-or-later
// :feature:map: Owned by M1 (map) and M3 (feature details). The map, layers, basemaps and the identify callback live here.
plugins {
  alias(libs.plugins.android.library)
  alias(libs.plugins.compose.compiler)
}

android {
  namespace = "org.gratisgis.field.feature.map"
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
  implementation(project(":core:design"))
  implementation(project(":core:database"))
  implementation(project(":core:network"))
  implementation(project(":core:engine"))
  implementation(libs.maplibre.android)
  implementation(libs.okhttp)
  implementation(libs.androidx.lifecycle.runtime.compose)
  implementation(libs.kotlinx.coroutines.android)
  api(libs.kotlinx.serialization.json)
  val composeBom = platform(libs.androidx.compose.bom)
  implementation(composeBom)
  implementation(libs.androidx.compose.ui)
  implementation(libs.androidx.compose.material3)

  testImplementation(libs.junit)
}
