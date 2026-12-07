// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class BasemapSelectionTest {
  private val pkg = PackageExtent("a1", "Bear Creek", "/data/a1.pmtiles", listOf(-81.65, 38.34, -81.61, 38.38), 8, 14)
  private val web = OnlineBasemap(tileUrl = "https://tiles.example/{z}/{x}/{y}.png")
  private val inside = LatLon(38.36, -81.63)
  private val outside = LatLon(40.0, -75.0)

  @Test
  fun onlineInsideAPackagePrefersThePackage() {
    assertEquals(BasemapChoice.Offline(pkg), chooseBasemap(true, listOf(pkg), inside, web))
  }

  @Test
  fun onlineOutsideEveryPackageUsesTheWebMapBasemap() {
    assertEquals(BasemapChoice.Online(web), chooseBasemap(true, listOf(pkg), outside, web))
  }

  @Test
  fun offlineInsideAPackageUsesIt() {
    assertEquals(BasemapChoice.Offline(pkg), chooseBasemap(false, listOf(pkg), inside, web))
  }

  @Test
  fun offlineOutsideEveryPackageHasNoBasemapHere() {
    assertEquals(BasemapChoice.NoBasemapHere, chooseBasemap(false, listOf(pkg), outside, web))
  }

  @Test
  fun offlineWithNoPackagesHasNoBasemapHere() {
    assertEquals(BasemapChoice.NoBasemapHere, chooseBasemap(false, emptyList(), inside, web))
  }

  @Test
  fun onlineWithoutAUsableWebBasemapHasNoBasemapHere() {
    assertEquals(BasemapChoice.NoBasemapHere, chooseBasemap(true, emptyList(), inside, OnlineBasemap()))
    assertEquals(BasemapChoice.NoBasemapHere, chooseBasemap(true, emptyList(), inside, null))
  }

  @Test
  fun unknownCenterFallsBackToOnline() {
    assertEquals(BasemapChoice.Online(web), chooseBasemap(true, listOf(pkg), null, web))
    assertEquals(BasemapChoice.NoBasemapHere, chooseBasemap(false, listOf(pkg), null, web))
  }

  @Test
  fun aPackageWithoutAnExtentNeverMatches() {
    val noBox = pkg.copy(bbox = emptyList())
    assertTrue(!noBox.contains(inside))
  }

  @Test
  fun theBoxEdgesCountAsInside() {
    assertTrue(pkg.contains(LatLon(38.34, -81.65)))
    assertTrue(pkg.contains(LatLon(38.38, -81.61)))
  }

  @Test
  fun aBasemapThePersonPickedWinsWhileOnline() {
    val picked = OnlineBasemap(tileUrl = "https://tiles.example/imagery/{z}/{x}/{y}.png")
    assertEquals(BasemapChoice.Online(picked), chooseBasemap(true, listOf(pkg), inside, web, picked))
  }

  @Test
  fun aPickedBasemapIsIgnoredOfflineWhereThePackageStillWins() {
    val picked = OnlineBasemap(tileUrl = "https://tiles.example/imagery/{z}/{x}/{y}.png")
    assertEquals(BasemapChoice.Offline(pkg), chooseBasemap(false, listOf(pkg), inside, web, picked))
    assertEquals(BasemapChoice.NoBasemapHere, chooseBasemap(false, emptyList(), outside, web, picked))
  }
}
