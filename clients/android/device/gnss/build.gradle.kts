// SPDX-License-Identifier: AGPL-3.0-or-later
// :device:gnss: external GNSS receivers (Bluetooth SPP and USB serial NMEA)
// read through the engine's shared parser, the track log foreground
// service, and the Location screen (design 1k). Owned by G1.
plugins {
  alias(libs.plugins.android.library)
  alias(libs.plugins.compose.compiler)
}

// The same files the web suite parses (packages/shared-types), so both
// clients are checked against the same recorded NMEA bytes.
val nmeaFixtures = rootProject.layout.projectDirectory.dir("../../packages/shared-types/src/__fixtures__/nmea").asFile.canonicalPath
val fieldEngineBundle = rootProject.layout.projectDirectory.file("../../packages/field-engine/dist/gratis-field-engine.js").asFile.absolutePath

android {
  namespace = "org.gratisgis.field.device.gnss"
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
  buildFeatures {
    compose = true
  }
}

kotlin {
  jvmToolchain(17)
}

androidComponents {
  onVariants { variant ->
    // The instrumented test reads the logs as assets of the test APK.
    variant.androidTest?.sources?.assets?.addStaticSourceDirectory(nmeaFixtures)
  }
}

// Local unit tests run on the desktop JVM, which cannot load the
// Android native library; use the -jvm artifact there (see :core:engine).
configurations.matching { it.name.endsWith("UnitTestRuntimeClasspath") }.configureEach {
  resolutionStrategy.dependencySubstitution {
    substitute(module("io.github.dokar3:quickjs-kt-android"))
      .using(module("io.github.dokar3:quickjs-kt-jvm:${libs.versions.quickjsKt.get()}"))
  }
}

tasks.withType<Test>().configureEach {
  systemProperty("gratisgis.fieldEngine.bundle", fieldEngineBundle)
  systemProperty("gratisgis.nmeaFixtures", nmeaFixtures)
}

dependencies {
  api(project(":core:location"))
  api(project(":core:database"))
  implementation(project(":core:engine"))
  implementation(project(":core:design"))
  implementation(libs.androidx.core.ktx)
  implementation(libs.androidx.activity.compose)
  implementation(libs.androidx.lifecycle.runtime.compose)
  implementation(libs.kotlinx.coroutines.android)
  api(libs.kotlinx.serialization.json)
  val composeBom = platform(libs.androidx.compose.bom)
  implementation(composeBom)
  implementation(libs.androidx.compose.ui)
  implementation(libs.androidx.compose.material3)

  testImplementation(libs.junit)
  testImplementation(libs.kotlinx.coroutines.test)

  androidTestImplementation(libs.androidx.test.core)
  androidTestImplementation(libs.androidx.test.ext.junit)
  androidTestImplementation(libs.androidx.test.runner)
  androidTestImplementation(libs.junit)
  androidTestImplementation(libs.kotlinx.coroutines.test)
}
