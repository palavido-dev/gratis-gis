// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.location

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LocationLogicTest {

  private fun fix(lat: Double, lon: Double, acc: Double? = 3.0, at: Long = 0, alt: Double? = null) =
    GpsFix(lat = lat, lon = lon, accuracyM = acc, altitudeM = alt, fixAtMs = 1_000 + at, elapsedMs = at)

  @Test
  fun averageOfFiveFixesIsTheMeanPosition() {
    val a = FixAverager(target = 5)
    val offsets = listOf(0.0, 2.0, -2.0, 4.0, -4.0)
    offsets.forEachIndexed { i, d -> assertTrue(a.add(fix(34.0 + d * 1e-6, -117.0 - d * 1e-6, 3.0, at = i.toLong()))) }
    assertTrue(a.complete)
    val r = a.result()!!
    assertEquals(34.0, r.lat, 1e-9)
    assertEquals(-117.0, r.lon, 1e-9)
    assertEquals(3.0, r.accuracyM!!, 1e-9)
  }

  @Test
  fun reportedAccuracyIsTheMeanOfTheFixesNotABetterTheoreticalFigure() {
    val a = FixAverager(target = 4)
    listOf(2.0, 4.0, 2.0, 4.0).forEachIndexed { i, acc -> a.add(fix(34.0, -117.0, acc, i.toLong())) }
    assertEquals(3.0, a.accuracyM!!, 1e-9)
  }

  @Test
  fun fixesWorseThanTheLimitAreRejectedAndCounted() {
    val a = FixAverager(target = 3, rejectOverM = 5.0)
    assertFalse(a.add(fix(34.0, -117.0, 9.0, 0)))
    assertTrue(a.add(fix(34.0, -117.0, 4.0, 1)))
    assertEquals(1, a.size)
    assertEquals(1, a.rejected)
    assertFalse(a.complete)
  }

  @Test
  fun theSameFixTwiceCountsOnce() {
    val a = FixAverager(target = 3)
    assertTrue(a.add(fix(34.0, -117.0, 3.0, 7)))
    assertFalse(a.add(fix(34.0, -117.0, 3.0, 7)))
    assertEquals(1, a.size)
  }

  @Test
  fun anEmptyAveragerHasNoResult() {
    assertNull(FixAverager().result())
    assertNull(FixAverager().accuracyM)
  }

  @Test
  fun noRejectLimitKeepsEverything() {
    val a = FixAverager(target = 2, rejectOverM = null)
    assertTrue(a.add(fix(34.0, -117.0, 80.0, 0)))
    assertTrue(a.add(fix(34.0, -117.0, 90.0, 1)))
    assertTrue(a.complete)
  }

  @Test
  fun fixAgeIsOnTheMonotonicClock() {
    val f = fix(34.0, -117.0, at = 5_000)
    assertEquals(2_000, f.ageMs(7_000))
    assertEquals(0, f.ageMs(1_000))
    assertFalse(GpsBanners.isStale(f, 5_000 + 10_000))
    assertTrue(GpsBanners.isStale(f, 5_000 + 10_001))
  }

  @Test
  fun bandsFollowTheWebRuntime() {
    assertEquals(GpsBand.Excellent, GpsBanners.band(5.0))
    assertEquals(GpsBand.Good, GpsBanners.band(5.1))
    assertEquals(GpsBand.Good, GpsBanners.band(15.0))
    assertEquals(GpsBand.Fair, GpsBanners.band(50.0))
    assertEquals(GpsBand.Poor, GpsBanners.band(50.1))
    assertEquals(GpsBand.Unknown, GpsBanners.band(null))
  }

  @Test
  fun bannerStateMapping() {
    val now = 100_000L
    val fresh = fix(34.0, -117.0, 4.0, at = now - 1_000)
    val old = fix(34.0, -117.0, 4.0, at = now - 60_000)
    assertEquals(GpsBanner.NoPermission, GpsBanners.of(LocationState(permissionGranted = false), now))
    assertEquals(GpsBanner.Off, GpsBanners.of(LocationState(permissionGranted = true, providerEnabled = false), now))
    assertEquals(GpsBanner.WaitingForFix, GpsBanners.of(LocationState(permissionGranted = true), now))
    assertEquals(GpsBanner.WaitingForFix, GpsBanners.of(LocationState(permissionGranted = true, fix = old), now))
    assertEquals(
      GpsBanner.Accuracy(4.0, GpsBand.Excellent, 12, 18),
      GpsBanners.of(LocationState(permissionGranted = true, fix = fresh, satellitesUsed = 12, satellitesInView = 18), now),
    )
  }

  @Test
  fun permissionBeatsProviderOff() {
    assertEquals(
      GpsBanner.NoPermission,
      GpsBanners.of(LocationState(permissionGranted = false, providerEnabled = false), 0),
    )
  }

  @Test
  fun engineJsonCarriesTheFixAndNullsForMissingFields() {
    val j = fix(34.5, -117.5, 3.0, at = 10).toEngineJson()
    assertEquals("34.5", j["lat"].toString())
    assertEquals("-117.5", j["lon"].toString())
    assertEquals("null", j["altitudeM"].toString())
    assertEquals("1010", j["fixAt"].toString())
  }

  @Test
  fun aFixSurvivesTheEngineJsonRoundTripExceptItsClock() {
    val f = GpsFix(34.5, -117.5, 3.5, 100.0, 4.0, 90.0, 1.5, 1_700_000_000_000, 55, 9)
    val back = GpsFix.fromEngineJson(f.toEngineJson())!!
    assertEquals(f.copy(elapsedMs = 0), back)
    assertNull(GpsFix.fromEngineJson(kotlinx.serialization.json.JsonObject(emptyMap())))
  }

  @Test
  fun thePhonesOwnFixSaysSoAndNamesNoReceiver() {
    val j = fix(34.5, -117.5, 3.0, at = 10).toEngineJson()
    assertEquals("\"device-gnss\"", j["sourceType"].toString())
    assertNull(j["gnss"])
  }

  @Test
  fun aReceiversFixCarriesItsDetailsAndTheyComeBack() {
    val g = GnssDetails(
      receiver = "R10", fixType = 4, fixTypeLabel = "RTK fixed", satellites = 18, hdop = 0.6, pdop = 1.0,
      vdop = 0.8, correctionAgeS = 1.5, stationId = "0001", hRmsM = 0.02, vRmsM = 0.03,
    )
    val f = GpsFix(34.5, -117.5, 0.02, null, 0.03, null, null, 1_700_000_000_000, 55, 18, g)
    val j = f.toEngineJson()
    assertNull("a receiver fix is not the phone's", j["sourceType"])
    assertEquals("\"RTK fixed\"", (j["gnss"] as kotlinx.serialization.json.JsonObject)["fixTypeLabel"].toString())
    assertEquals(f.copy(elapsedMs = 0), GpsFix.fromEngineJson(j))
  }

  @Test
  fun aFixWithNoAccuracyIsSkippedWhenThereIsALimit() {
    val a = FixAverager(target = 2, rejectOverM = 5.0)
    assertFalse(a.add(fix(34.0, -117.0, null, 0)))
    assertEquals(1, a.rejected)
    val open = FixAverager(target = 2, rejectOverM = null)
    assertTrue(open.add(fix(34.0, -117.0, null, 0)))
  }

  @Test
  fun approximateOnlyHasItsOwnBannerAndNeverCountsAsWatching() {
    assertEquals(
      GpsBanner.ApproximateOnly,
      GpsBanners.of(LocationState(permissionGranted = false, approximateOnly = true), 0),
    )
  }

  @Test
  fun bothLocationPermissionsAreRequested() {
    assertEquals(
      listOf("android.permission.ACCESS_FINE_LOCATION", "android.permission.ACCESS_COARSE_LOCATION"),
      LocationPermissions.REQUEST.toList(),
    )
  }
}

class LocationMergeTest {
  private fun fix(at: Long, lat: Double = 38.0, acc: Double = 0.02) =
    GpsFix(lat = lat, lon = -78.0, accuracyM = acc, fixAtMs = 1_000, elapsedMs = at, satellitesUsed = 18)

  private val receiver = ReceiverInfo("Arrow Gold", "bluetooth", fixType = 4, hdop = 0.7)

  private val device = LocationState(permissionGranted = false, providerEnabled = false, fix = null)

  @Test
  fun `a fresh receiver fix wins and needs no location permission`() {
    val external = LocationState(fix = fix(at = 10_000), receiver = receiver)
    val merged = LocationMerge.merge(device, external, nowElapsedMs = 12_000)
    assertEquals(0.02, merged.fix?.accuracyM)
    assertEquals(receiver, merged.receiver)
    assertTrue(merged.permissionGranted)
    assertTrue(merged.providerEnabled)
    assertTrue(GpsBanners.of(merged, 12_000) is GpsBanner.Accuracy)
  }

  @Test
  fun `a silent receiver hands back to the device gps`() {
    val own = LocationState(permissionGranted = true, fix = fix(at = 20_000, acc = 6.0, lat = 39.0))
    val external = LocationState(fix = fix(at = 10_000), receiver = receiver)
    val merged = LocationMerge.merge(own, external, nowElapsedMs = 20_500)
    assertEquals(39.0, merged.fix?.lat)
    assertNull(merged.receiver)
  }

  @Test
  fun `a connected receiver with no fix yet changes nothing`() {
    val external = LocationState(fix = null, receiver = receiver)
    assertEquals(device, LocationMerge.merge(device, external, nowElapsedMs = 1_000))
  }
}
