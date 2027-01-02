// SPDX-License-Identifier: AGPL-3.0-or-later
// :core:design: the Contour tokens (docs/design/field-app/README.md,
// values from apps/portal-web/src/app/globals.css) as a Compose theme,
// plus the placeholder screen frame and the strings every module shares.
plugins {
  alias(libs.plugins.android.library)
  alias(libs.plugins.compose.compiler)
}

android {
  namespace = "org.gratisgis.field.core.design"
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
  val composeBom = platform(libs.androidx.compose.bom)
  api(composeBom)
  api(libs.androidx.compose.ui)
  api(libs.androidx.compose.material3)
  testImplementation(libs.junit)
}
