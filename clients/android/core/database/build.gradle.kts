// SPDX-License-Identifier: AGPL-3.0-or-later
// :core:database: Room. The stores mirror the web runtime's IndexedDB
// layout in apps/portal-web/src/lib/offline-store.ts (deployments,
// features, forms, pickLists, queue, blobs, meta); the field names on
// the queue table are contract with the drain and with the engine
// bundle, which takes QueueRecord JSON as input.
plugins {
  alias(libs.plugins.android.library)
  alias(libs.plugins.kotlin.serialization)
  alias(libs.plugins.ksp)
  alias(libs.plugins.androidx.room)
}

android {
  namespace = "org.gratisgis.field.core.database"
  // API 37.2: required by AndroidX, QuickJS, and OkHttp AAR metadata. minSdk stays 28.
  compileSdk {
    version = release(37) {
      minorApiLevel = 2
    }
  }
  defaultConfig {
    minSdk = 28
    testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
  }
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }
}

kotlin {
  jvmToolchain(17)
}

room {
  // Exported schemas are the migration history; commit them.
  schemaDirectory("$projectDir/schemas")
}

dependencies {
  api(libs.androidx.room.runtime)
  ksp(libs.androidx.room.compiler)
  api(libs.kotlinx.coroutines.core)
  api(libs.kotlinx.serialization.json)

  testImplementation(libs.junit)

  // The migration test (src/androidTest) runs on the emulator job. The
  // Room plugin puts the exported schemas on its asset path.
  androidTestImplementation(libs.androidx.room.testing)
  androidTestImplementation(libs.androidx.test.core)
  androidTestImplementation(libs.androidx.test.ext.junit)
  androidTestImplementation(libs.androidx.test.runner)
  androidTestImplementation(libs.junit)
}
