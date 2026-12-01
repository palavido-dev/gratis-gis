// SPDX-License-Identifier: AGPL-3.0-or-later
// :core:location: device position for capture. Empty in N1; M2 fills it
// with the platform LocationManager source (decision D3, no Play Services).
plugins {
  alias(libs.plugins.android.library)
}

android {
  namespace = "org.gratisgis.field.core.location"
  compileSdk = 36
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
}
