// SPDX-License-Identifier: AGPL-3.0-or-later
pluginManagement {
    repositories {
        google {
            content {
                includeGroupByRegex("androidx.*")
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("com\\.google.*")
            }
        }
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google {
            content {
                includeGroupByRegex("androidx.*")
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("com\\.google.*")
            }
        }
        mavenCentral()
    }
}

plugins {
    id("org.gradle.toolchains.foojay-resolver-convention") version "1.0.0"
}

rootProject.name = "gratis-gis-field"
include(":app")
include(":core:engine")
include(":core:network")
include(":core:database")
include(":core:design")
include(":core:location")
include(":device:gnss")
include(":core:testing")
include(":feature:auth")
include(":feature:sync")
include(":feature:map")
include(":feature:capture")
include(":feature:forms")
include(":feature:camera")
include(":feature:outbox")
include(":feature:offline")
