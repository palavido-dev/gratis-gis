// SPDX-License-Identifier: AGPL-3.0-or-later
// :feature:sync: take a collection offline and bring edits back.
// Orchestration only. Which rows to replay, whether a row is
// claimable, how edits fold, and what an HTTP status means for a
// queued edit are all answered by the engine bundle (queue.*,
// sync.outcome); this module asks and acts.
plugins {
  alias(libs.plugins.android.library)
  alias(libs.plugins.kotlin.serialization)
}

android {
  namespace = "org.gratisgis.field.feature.sync"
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
  api(project(":core:engine"))
  api(project(":core:network"))
  api(project(":core:database"))
  implementation(libs.kotlinx.coroutines.android)
  implementation(libs.androidx.work.runtime)

  testImplementation(libs.junit)
  testImplementation(libs.kotlinx.coroutines.test)
}
