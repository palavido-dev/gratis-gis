// SPDX-License-Identifier: AGPL-3.0-or-later
// :core:location: device position for capture. The platform
// LocationManager (decision D3, no Play Services), foreground only (D9).
plugins {
  alias(libs.plugins.android.library)
}

android {
  namespace = "org.gratisgis.field.core.location"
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
  api(libs.kotlinx.serialization.json)
  api(libs.kotlinx.coroutines.android)

  testImplementation(libs.junit)
  testImplementation(libs.kotlinx.coroutines.test)
}
