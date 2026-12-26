// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.pictures

import java.io.File
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class PictureCacheTest {
  @get:Rule val tmp = TemporaryFolder()

  private val api = "https://portal.example/api"
  private var who: String? = "u1|portal"
  private var clock = 1_000L
  private val plainCalls = mutableListOf<String>()
  private val signedCalls = mutableListOf<String>()
  private var plainAnswer: ByteArray? = byteArrayOf(1, 2, 3)

  private fun cache(root: File = File(tmp.root, "pics"), total: Long = 1000, one: Long = 100) = PictureCache(
    root = root,
    account = { who },
    apiBaseUrl = { api },
    signedIn = { url, _ -> signedCalls += url; byteArrayOf(7, 7) },
    plain = { url, _ -> plainCalls += url; plainAnswer },
    maxBytes = one,
    totalCap = total,
    now = { clock++ },
  )

  @Test
  fun aPictureIsFetchedOnceAndThenReadFromThePhone() = runTest {
    val c = cache()
    assertArrayEquals(byteArrayOf(1, 2, 3), c.bytes("https://images.example/a.png"))
    plainAnswer = null
    assertArrayEquals(byteArrayOf(1, 2, 3), c.bytes("https://images.example/a.png"))
    assertEquals(1, plainCalls.size)
  }

  @Test
  fun aFailureIsNotKeptSoTheNextShowAsksAgain() = runTest {
    val c = cache()
    plainAnswer = null
    assertNull(c.bytes("https://images.example/a.png"))
    plainAnswer = byteArrayOf(5)
    assertArrayEquals(byteArrayOf(5), c.bytes("https://images.example/a.png"))
    assertEquals(2, plainCalls.size)
  }

  @Test
  fun thePortalsOwnAddressUsesTheSignedInClientAndNothingElseDoes() = runTest {
    val c = cache()
    c.bytes("https://portal.example/api/files/a.png")
    c.bytes("https://images.example/a.png")
    c.bytes("/uploads/b.png")
    assertEquals(listOf("https://portal.example/api/files/a.png"), signedCalls)
    assertEquals(listOf("https://images.example/a.png", "https://portal.example/uploads/b.png"), plainCalls)
  }

  @Test
  fun anotherAccountNeverReadsAPicturePutAwayForThisOne() = runTest {
    val c = cache()
    c.bytes("https://images.example/a.png")
    who = "u2|portal"
    plainAnswer = byteArrayOf(9)
    assertArrayEquals(byteArrayOf(9), c.bytes("https://images.example/a.png"))
    assertEquals(2, plainCalls.size)
    assertTrue(c.accountDir("u1|portal").exists() && c.accountDir("u2|portal").exists())
    assertTrue(c.accountDir("u1|portal") != c.accountDir("u2|portal"))
  }

  @Test
  fun signedOutThereAreNoPicturesAndNothingIsAsked() = runTest {
    who = null
    assertNull(cache().bytes("https://images.example/a.png"))
    assertTrue(plainCalls.isEmpty())
  }

  @Test
  fun aPictureOverTheSizeCapOrAnEmptyOneIsNotKept() = runTest {
    val c = cache(one = 2)
    assertNull(c.bytes("https://images.example/a.png"))
    plainAnswer = ByteArray(0)
    assertNull(cache().bytes("https://images.example/b.png"))
  }

  @Test
  fun pastTheTotalCapThePictureUsedLongestAgoGoesFirst() = runTest {
    val c = cache(total = 10, one = 100)
    plainAnswer = ByteArray(4) { 1 }
    c.bytes("https://images.example/a.png")
    c.bytes("https://images.example/b.png")
    // a is used again, so b is now the oldest.
    c.bytes("https://images.example/a.png")
    c.bytes("https://images.example/c.png")
    val dir = File(c.accountDir("u1|portal"), "lazy")
    assertEquals(2, dir.listFiles()!!.size)
    plainCalls.clear()
    c.bytes("https://images.example/a.png")
    assertTrue(plainCalls.isEmpty())
    c.bytes("https://images.example/b.png")
    assertEquals(listOf("https://images.example/b.png"), plainCalls)
  }

  @Test
  fun aDataPictureNeedsNoFetchAndNoFile() = runTest {
    val c = cache()
    val got = c.bytes("data:image/png;base64," + java.util.Base64.getEncoder().encodeToString(byteArrayOf(4, 4)))
    assertArrayEquals(byteArrayOf(4, 4), got)
    assertTrue(plainCalls.isEmpty() && signedCalls.isEmpty())
    assertFalse(File(tmp.root, "pics").exists())
  }

  @Test
  fun clearingRemovesEveryAccountsPictures() = runTest {
    val c = cache()
    c.bytes("https://images.example/a.png")
    c.clearAll()
    assertFalse(File(tmp.root, "pics").exists())
  }

  @Test
  fun aPictureStillOnItsWayWhenTheDeviceIsClearedIsNotPutAwayAfterwards() = runTest {
    lateinit var c: PictureCache
    c = PictureCache(
      root = File(tmp.root, "pics"),
      account = { who },
      apiBaseUrl = { api },
      signedIn = { _, _ -> null },
      plain = { _, _ ->
        // The sign-out lands while the picture is being fetched.
        c.clearAll()
        byteArrayOf(1, 2, 3)
      },
      now = { clock++ },
    )
    assertArrayEquals(byteArrayOf(1, 2, 3), c.bytes("https://images.example/a.png"))
    assertFalse("nothing is kept after the clear", File(tmp.root, "pics").exists())
  }

  @Test
  fun aPictureStillOnItsWayWhenTheAccountChangesIsNotPutAwayUnderTheOldOne() = runTest {
    val c = PictureCache(
      root = File(tmp.root, "pics"),
      account = { who },
      apiBaseUrl = { api },
      signedIn = { _, _ -> null },
      plain = { _, _ ->
        who = "u2|portal"
        byteArrayOf(1)
      },
      now = { clock++ },
    )
    assertArrayEquals(byteArrayOf(1), c.bytes("https://images.example/a.png"))
    assertFalse(File(tmp.root, "pics").exists())
  }
}
