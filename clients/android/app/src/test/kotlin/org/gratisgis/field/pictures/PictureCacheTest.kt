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

  // ---- a downloaded collection's pictures ----

  private val a = "https://images.example/a.png"
  private val b = "https://images.example/b.png"
  private val c2 = "https://images.example/c.png"
  private fun kept(c: PictureCache, name: String) = File(File(c.accountDir("u1|portal"), "kept"), PictureCache.hash(name))
  private fun lazy(c: PictureCache, name: String) = File(File(c.accountDir("u1|portal"), "lazy"), PictureCache.hash(name))
  private fun indexFile(c: PictureCache) = File(c.accountDir("u1|portal"), "kept-index.json")

  @Test
  fun aPictureTwoCollectionsShareStaysUntilTheLastOneGoes() = runTest {
    val c = cache()
    c.keep("col1", listOf(a, b))
    c.keep("col2", listOf(b, c2))
    assertTrue(kept(c, a).isFile && kept(c, b).isFile && kept(c, c2).isFile)
    c.forget("col1", who!!)
    assertFalse("only col1 wanted it", kept(c, a).isFile)
    assertTrue("col2 still lists it", kept(c, b).isFile)
    assertTrue(kept(c, c2).isFile)
    c.forget("col2", who!!)
    assertFalse(kept(c, b).isFile || kept(c, c2).isFile)
  }

  @Test
  fun twoDownloadsAtOnceBothKeepTheirEntries() = runTest {
    val c = cache()
    kotlinx.coroutines.coroutineScope {
      val one = kotlinx.coroutines.async { c.keep("col1", listOf(a)) }
      val two = kotlinx.coroutines.async { c.keep("col2", listOf(b)) }
      one.await()
      two.await()
    }
    val text = indexFile(c).readText()
    assertTrue("both entries: $text", text.contains("col1") && text.contains("col2"))
    assertTrue(kept(c, a).isFile && kept(c, b).isFile)
  }

  @Test
  fun theEntryIsWrittenBeforeItsPicturesArrive() = runTest {
    lateinit var c: PictureCache
    var listedWhileFetching = false
    c = PictureCache(
      root = File(tmp.root, "pics"), account = { who }, apiBaseUrl = { api }, signedIn = { _, _ -> null },
      plain = { _, _ ->
        listedWhileFetching = File(c.accountDir("u1|portal"), "kept-index.json").readText().contains("col1")
        byteArrayOf(1)
      },
      now = { clock++ },
    )
    c.keep("col1", listOf(a))
    assertTrue(listedWhileFetching)
  }

  @Test
  fun anIndexThatCannotBeReadNeverDeletesAnythingAndTheKeptFilesBecomeLazyOnes() = runTest {
    val c = cache()
    c.keep("col1", listOf(a))
    indexFile(c).writeText("not json {")
    c.forget("col1", who!!)
    assertTrue("the file is still there, now as a lazy one", lazy(c, a).isFile)
    assertFalse(kept(c, a).isFile)
    plainCalls.clear()
    assertArrayEquals(byteArrayOf(1, 2, 3), c.bytes(a))
    assertTrue("served from the phone", plainCalls.isEmpty())
    // A missing index with kept files is the same case.
    c.keep("col2", listOf(b))
    indexFile(c).delete()
    c.keep("col3", listOf(c2))
    assertTrue("col2's picture was kept, not deleted", lazy(c, b).isFile)
  }

  @Test
  fun aFormThatChangedReplacesItsEntryAndThePicturesNoOneListsGo() = runTest {
    val c = cache()
    c.keep("col1", listOf(a, b))
    c.keep("col1", listOf(a, c2))
    assertTrue(kept(c, a).isFile && kept(c, c2).isFile)
    assertFalse("b is no longer on the form", kept(c, b).isFile)
  }

  @Test
  fun aCollectionRemovedWhileItsPicturesAreOnTheirWayGetsNothingWrittenBack() = runTest {
    lateinit var c: PictureCache
    c = PictureCache(
      root = File(tmp.root, "pics"), account = { who }, apiBaseUrl = { api }, signedIn = { _, _ -> null },
      plain = { _, _ ->
        c.forget("col1", who!!)
        byteArrayOf(1, 2)
      },
      now = { clock++ },
    )
    c.keep("col1", listOf(a, b))
    assertFalse(kept(c, a).isFile || kept(c, b).isFile)
  }

  @Test
  fun aKeptPictureThatDidNotArriveIsKeptWhenAFormFirstShowsIt() = runTest {
    val c = cache()
    plainAnswer = null
    c.keep("col1", listOf(a))
    assertFalse(kept(c, a).isFile)
    plainAnswer = byteArrayOf(4, 5)
    assertArrayEquals(byteArrayOf(4, 5), c.bytes(a))
    assertTrue("it belongs to a collection, so it is kept", kept(c, a).isFile)
    assertFalse(lazy(c, a).isFile)
  }

  @Test
  fun aLazyCopyOfAPictureACollectionNeedsBecomesAKeptOne() = runTest {
    val c = cache()
    c.bytes(a)
    assertTrue(lazy(c, a).isFile)
    plainCalls.clear()
    c.keep("col1", listOf(a))
    assertTrue(kept(c, a).isFile && !lazy(c, a).isFile)
    assertTrue("no second fetch", plainCalls.isEmpty())
  }

  @Test
  fun keptPicturesAreNeverDroppedForLazyOnesAndStopAtTheirBudget() = runTest {
    val c = cache(total = 20, one = 100)
    plainAnswer = ByteArray(6) { 1 }
    c.keep("col1", listOf(a, b, c2, "https://images.example/d.png"))
    // keptCap is 80% of 20 = 16: two pictures of 6 fit, a third would not.
    val keptFiles = File(c.accountDir("u1|portal"), "kept").listFiles()!!.filter { it.isFile }
    assertEquals(2, keptFiles.size)
    c.bytes("https://images.example/z.png")
    assertEquals("the lazy picture does not push a kept one out", 2, File(c.accountDir("u1|portal"), "kept").listFiles()!!.size)
  }

  @Test
  fun aRemovalForAnotherAccountEditsThatAccountsIndexNotTheSignedInOne() = runTest {
    val c = cache()
    c.keep("col1", listOf(a))
    who = "u2|portal"
    c.keep("col1", listOf(b))
    // The signed-in account is u2 now, but the removal is for u1.
    c.forget("col1", "u1|portal")
    assertFalse("u1's picture went", kept(c, a).isFile)
    assertTrue("u2's entry is untouched", File(File(c.accountDir("u2|portal"), "kept"), PictureCache.hash(b)).isFile)
  }

  @Test
  fun forgetWithNoIndexFileAndNoKeptFilesChangesNothing() = runTest {
    val c = cache()
    c.forget("col1", "u1|portal")
    assertFalse(indexFile(c).exists())
    assertTrue(!kept(c, a).exists())
  }

  @Test
  fun aFetcherThatNeverAnswersEndsWithTheBudgetAndKeepsNothing() = runTest {
    val c = PictureCache(
      root = File(tmp.root, "pics"), account = { who }, apiBaseUrl = { api }, signedIn = { _, _ -> null },
      plain = { _, _ -> kotlinx.coroutines.delay(Long.MAX_VALUE / 4); byteArrayOf(1) },
      keepBudgetMs = 200, now = { clock++ },
    )
    c.keep("col1", listOf(a, b))
    assertFalse(kept(c, a).isFile || kept(c, b).isFile)
    assertTrue("the entry stays, so a later show can keep them", indexFile(c).readText().contains("col1"))
  }
}
