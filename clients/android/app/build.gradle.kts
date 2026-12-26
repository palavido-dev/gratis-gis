// SPDX-License-Identifier: AGPL-3.0-or-later
import java.util.Base64

plugins {
  alias(libs.plugins.android.application)
  alias(libs.plugins.compose.compiler)
  alias(libs.plugins.kotlin.serialization)
}

// Release identity comes from the git tag, never from this file.
// `android-v0.2.0` is built with -PandroidVersionName=0.2.0 (the release
// workflow passes it). versionCode = major * 1_000_000 + minor * 1_000
// + patch, so 0.2.0 is 2000 and 1.0.0 is 1000000. It only ever goes up
// as long as minor and patch stay under 1000, which the build checks.
// Without the property (local and PR builds) the app is 0.1.0.
val appVersionName = providers.gradleProperty("androidVersionName").orElse("0.1.0").get()
val appVersionCode: Int = run {
  val m = Regex("""(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)""").matchEntire(appVersionName)
    ?: error("androidVersionName must be MAJOR.MINOR.PATCH with no leading zeros, got '$appVersionName'")
  val (major, minor, patch) = m.destructured.toList().map { it.toInt() }
  check(minor < 1000 && patch < 1000 && major < 2000) { "Version $appVersionName is out of range for versionCode" }
  val code = major * 1_000_000 + minor * 1_000 + patch
  check(code > 0) { "Version $appVersionName gives versionCode 0; Android needs a positive one. Use 0.0.1 or higher." }
  code
}

// Release signing key, from the environment only (see
// docs/operations/android-signing.md). All four or none: a partly set
// environment is a mistake, not an unsigned build.
val signingEnv = listOf(
  "ANDROID_KEYSTORE_BASE64", "ANDROID_KEYSTORE_PASSWORD", "ANDROID_KEY_ALIAS", "ANDROID_KEY_PASSWORD",
).associateWith { providers.environmentVariable(it).orNull?.takeIf(String::isNotBlank) }
val signingConfigured = signingEnv.values.all { it != null }
check(signingConfigured || signingEnv.values.all { it == null }) {
  "Release signing is half configured. Missing: ${signingEnv.filterValues { it == null }.keys.joinToString()}"
}
// CI smoke test only: sign the release build with the debug key so an
// emulator can install the shrunk APK. Never used for a published file.
val releaseSmoke = providers.gradleProperty("releaseSmoke").isPresent

android {
  namespace = "org.gratisgis.field"
  // API 37.2: required by AndroidX, QuickJS, and OkHttp AAR metadata. targetSdk stays 36.
  compileSdk {
    version = release(37) {
      minorApiLevel = 2
    }
  }
  defaultConfig {
    applicationId = "org.gratisgis.field"
    minSdk = 28
    targetSdk = 36
    versionCode = appVersionCode
    versionName = appVersionName
    testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    // A test that hangs fails by name after four minutes, instead of stalling the whole job until it is cancelled.
    // The store screenshot run (ci/run-store-screenshots.sh) passes -PggTestTimeoutMs for its one long test: a value set
    // here would win over a -Pandroid.testInstrumentationRunnerArguments.timeout_msec on the command line.
    testInstrumentationRunnerArguments["timeout_msec"] = (project.findProperty("ggTestTimeoutMs") as String?) ?: "240000"
  }

  testOptions {
    // Animations make Compose tests flaky on a CI emulator.
    animationsDisabled = true
  }

  signingConfigs {
    if (signingConfigured) {
      create("release") {
        // Decoded into build/, which is git-ignored and never uploaded.
        val keystore = layout.buildDirectory.file("signing/release.jks").get().asFile
        keystore.parentFile.mkdirs()
        keystore.writeBytes(Base64.getMimeDecoder().decode(signingEnv.getValue("ANDROID_KEYSTORE_BASE64")))
        storeFile = keystore
        storePassword = signingEnv.getValue("ANDROID_KEYSTORE_PASSWORD")
        keyAlias = signingEnv.getValue("ANDROID_KEY_ALIAS")
        keyPassword = signingEnv.getValue("ANDROID_KEY_PASSWORD")
      }
    }
  }

  buildTypes {
    release {
      isMinifyEnabled = true
      isShrinkResources = true
      proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
      // Put the native symbol tables into the app bundle (BUNDLE-METADATA/.../debug.zip) so Play
      // Console can read native crash traces and stops warning that no debug symbols were uploaded.
      ndk {
        debugSymbolLevel = "SYMBOL_TABLE"
      }
      signingConfig = when {
        signingConfigured -> signingConfigs.getByName("release")
        releaseSmoke -> signingConfigs.getByName("debug")
        else -> null // unsigned: the release workflow refuses to publish this
      }
    }
  }

  // One APK per CPU family for download size, plus one universal APK
  // that installs anywhere (what the help page tells people to get).
  // An app bundle cannot be built with ABI splits on (AGP fails with "Multiple shrunk-resources
  // files found"; Play makes its own per-ABI splits from the bundle), so the release workflow
  // builds the bundle in a second Gradle call with -PnoAbiSplits=true.
  splits {
    abi {
      isEnable = providers.gradleProperty("noAbiSplits").orNull != "true"
      reset()
      include("arm64-v8a", "armeabi-v7a", "x86_64")
      isUniversalApk = true
    }
  }
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }
  buildFeatures {
    compose = true
    aidl = false
    buildConfig = true
    shaders = false
  }

  packaging {
    resources {
      excludes += "/META-INF/{AL2.0,LGPL2.1}"
    }
  }
}

kotlin {
  jvmToolchain(17)
}

dependencies {
  implementation(project(":core:engine"))
  implementation(project(":core:network"))
  implementation(project(":feature:auth"))
  implementation(project(":feature:sync"))
  implementation(project(":core:database"))
  implementation(project(":core:design"))
  implementation(project(":core:location"))
  implementation(project(":device:gnss"))
  implementation(project(":feature:map"))
  implementation(libs.maplibre.android)
  implementation(project(":feature:capture"))
  implementation(project(":feature:forms"))
  implementation(project(":feature:camera"))
  implementation(project(":feature:outbox"))
  implementation(project(":feature:offline"))

  val composeBom = platform(libs.androidx.compose.bom)
  implementation(composeBom)
  androidTestImplementation(composeBom)

  implementation(libs.androidx.core.ktx)
  implementation(libs.androidx.lifecycle.runtime.ktx)
  implementation(libs.androidx.activity.compose)
  implementation(libs.androidx.lifecycle.runtime.compose)
  implementation(libs.androidx.lifecycle.viewmodel.compose)
  implementation(libs.kotlinx.coroutines.android)
  implementation(libs.kotlinx.serialization.json)

  implementation(libs.androidx.compose.ui)
  implementation(libs.androidx.compose.ui.tooling.preview)
  implementation(libs.androidx.compose.material3)
  debugImplementation(libs.androidx.compose.ui.tooling)
  androidTestImplementation(libs.androidx.compose.ui.test.junit4)
  androidTestImplementation(libs.kotlinx.coroutines.test)
  debugImplementation(libs.androidx.compose.ui.test.manifest)

  testImplementation(libs.junit)
  testImplementation(libs.kotlinx.coroutines.test)

  androidTestImplementation(project(":core:testing"))
  androidTestImplementation(libs.ktor.client.okhttp)
  androidTestImplementation(libs.androidx.work.testing)
  androidTestImplementation(libs.androidx.test.core)
  androidTestImplementation(libs.androidx.test.ext.junit)
  androidTestImplementation(libs.androidx.test.runner)
  androidTestImplementation(libs.androidx.test.espresso.core)

  implementation(libs.androidx.navigation3.ui)
  implementation(libs.androidx.navigation3.runtime)
  implementation(libs.androidx.lifecycle.viewmodel.navigation3)
}
