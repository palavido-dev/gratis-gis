# Release shrinking (R8). Each block says why it exists; the CI release
# smoke test (clients/android/ci/release-smoke.sh) installs the shrunk
# APK and fails if the engine does not load, so a missing rule here is
# caught on the pull request, not on a phone.
#
# Libraries that ship their own consumer rules need nothing here:
# Room (generated DAOs), kotlinx.serialization (serializer lookup),
# OkHttp and Okio, Compose, AndroidX.

# quickjs-kt: the native library (libquickjs) looks up Kotlin classes
# and methods by name through JNI, which R8 cannot see.
-keep class com.dokar.quickjs.** { *; }
-keepclasseswithmembernames class * { native <methods>; }

# Ktor references JVM-only classes that do not exist on Android.
-dontwarn java.lang.management.**
-dontwarn org.slf4j.**
-dontwarn io.ktor.util.debug.**

# Keep line numbers so a crash report from a phone is readable once the
# mapping file (attached to each release as mapping.txt) is applied.
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile

# MapLibre Native (added with the map module) ships consumer rules for
# its JNI classes; if the release smoke test starts failing after the
# map lands, add `-keep class org.maplibre.** { *; }` here.
