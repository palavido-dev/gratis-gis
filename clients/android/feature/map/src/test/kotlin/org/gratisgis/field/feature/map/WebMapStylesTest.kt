// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WebMapStylesTest {
  private fun obj(s: String): JsonObject = Json.parseToJsonElement(s).jsonObject

  private val styled = obj(
    """{
      "opacity": 0.5,
      "scale": {"minZoom": 6, "maxZoom": null, "scaleWithZoom": false},
      "style": {
        "point": {"color": "#ff0000", "radius": 9, "strokeColor": "#000000", "strokeWidth": 2, "symbol": "circle"},
        "line": {"color": "#00aa00", "width": 4, "dashStyle": "dash", "cap": "butt", "join": "bevel"},
        "polygon": {"fillColor": "rgba(10,20,30,0.5)", "fillOpacity": 0.6, "strokeColor": "#111111", "strokeWidth": 3, "strokeDashStyle": "dot"}
      },
      "renderer": {"kind": "simple"}
    }""",
  )

  @Test
  fun readsTheWebStyleBlock() {
    val p = WebMapStyles.parse(styled)!!
    assertEquals(0.5, p.opacity, 0.0)
    assertEquals(6.0, p.minZoom!!, 0.0)
    assertNull(p.maxZoom)
    assertEquals(false, p.scaleWithZoom)
    assertEquals(PointPaint("#ff0000", 9.0, "#000000", 2.0), p.point)
    assertEquals(LinePaint("#00aa00", 4.0, listOf(4.0, 2.0), "butt", "bevel"), p.line)
    assertEquals("rgba(10,20,30,0.5)", p.polygon.fillColor)
    assertEquals(0.6, p.polygon.fillOpacity, 0.0)
    assertEquals(listOf(0.5, 2.0), p.polygon.strokeDash)
    assertEquals(LayerRenderer.Simple, p.renderer)
  }

  @Test
  fun noStyleBlockMeansNoPaint() {
    assertNull(WebMapStyles.parse(obj("""{"opacity":1}""")))
  }

  @Test
  fun aStyleWithGapsTakesTheEditorsDefaults() {
    val p = WebMapStyles.parse(obj("""{"style":{}}"""))!!
    assertEquals(1.0, p.opacity, 0.0)
    assertEquals(true, p.scaleWithZoom)
    assertEquals(3.0, p.line.width, 0.0)
    assertEquals("round", p.line.cap)
  }

  @Test
  fun swatchColourFollowsTheGeometry() {
    val p = WebMapStyles.parse(styled)!!
    assertEquals("#ff0000", p.swatchColor(GeometryKind.Point))
    assertEquals("#00aa00", p.swatchColor(GeometryKind.Line))
    assertEquals("rgba(10,20,30,0.5)", p.swatchColor(GeometryKind.Polygon))
  }

  @Test
  fun dashPresetsMatchTheWeb() {
    assertEquals(emptyList<Double>(), WebMapStyles.dashArray("solid"))
    assertEquals(emptyList<Double>(), WebMapStyles.dashArray(null))
    assertEquals(listOf(4.0, 2.0, 0.5, 2.0, 0.5, 2.0), WebMapStyles.dashArray("dash-dot-dot"))
  }

  @Test
  fun simpleRendererIsJustTheColour() {
    assertEquals(JsonPrimitive("#abc"), WebMapStyles.colorExpression(LayerRenderer.Simple, "#abc"))
  }

  @Test
  fun uniqueValuesBecomeAMatchWithTheFallbackLast() {
    val layer = obj(
      """{"style":{},"renderer":{"kind":"unique-values","field":"state","categories":[
        {"value":"ok","color":"#00ff00"},{"value":"bad","color":"#ff0000"},{"value":"ok","color":"#123456"}]}}""",
    )
    val r = WebMapStyles.parse(layer)!!.renderer
    assertEquals(
      """["match",["to-string",["get","state"]],"ok","#00ff00","bad","#ff0000","#999999"]""",
      WebMapStyles.colorExpression(r, "#999999").toString(),
    )
  }

  @Test
  fun anEmptyUniqueValuesRendererFallsBackToSimple() {
    val r = WebMapStyles.parse(obj("""{"style":{},"renderer":{"kind":"unique-values","field":"x","categories":[]}}"""))!!.renderer
    assertEquals(LayerRenderer.Simple, r)
  }

  @Test
  fun classBreaksBecomeAStepOverTheNumber() {
    val layer = obj("""{"style":{},"renderer":{"kind":"class-breaks","field":"depth","stops":[10,20],"colors":["#a","#b","#c"]}}""")
    val r = WebMapStyles.parse(layer)!!.renderer
    assertEquals(
      """["step",["to-number",["get","depth"]],"#a",10.0,"#b",20.0,"#c"]""",
      WebMapStyles.colorExpression(r, "#fff").toString(),
    )
  }

  @Test
  fun classBreakStopsAreSortedAndMadeStrictlyAscending() {
    val (stops, colors) = WebMapStyles.normalizeClassBreaks(listOf(20.0, 10.0, 10.0), listOf("a", "b", "c", "d"))!!
    assertEquals(listOf(10.0, 20.0), stops)
    // The stable sort keeps the first of the repeated 10s: its colour is the one after it ("c").
    assertEquals(listOf("a", "c", "b"), colors)
    assertNull(WebMapStyles.normalizeClassBreaks(emptyList(), listOf("a")))
    assertNull(WebMapStyles.normalizeClassBreaks(listOf(1.0), listOf("a")))
  }

  @Test
  fun timeBinsBecomeACaseChainOnTheIsoString() {
    val r = LayerRenderer.TimeBins("seen", listOf("2026-01-01", "2026-06-01"), listOf("#a", "#b", "#c"), "#d")
    val e = WebMapStyles.colorExpression(r, "#fff").toString()
    assertTrue(e.startsWith("""["case",["!",["has","seen"]],"#d",["!=",["typeof",["get","seen"]],"string"],"#d",["<",["get","seen"],"2026-01-01"],"#a""""))
    assertTrue(e.endsWith(""","#c"]"""))
  }

  @Test
  fun anIncompleteTimeBinsRendererFallsBackToTheColour() {
    val r = LayerRenderer.TimeBins("seen", listOf("2026-01-01"), listOf("#a"), "#d")
    assertEquals(JsonPrimitive("#fff"), WebMapStyles.colorExpression(r, "#fff"))
  }

  @Test
  fun radiusScalesWithZoomOnlyWhenAsked() {
    assertEquals(JsonPrimitive(8.0), WebMapStyles.radiusExpression(8.0, false))
    val e = WebMapStyles.radiusExpression(10.0, true).toString()
    assertTrue(e.startsWith("""["interpolate",["linear"],["zoom"],3.0,3.0,8.0,6.0,14.0,10.0,18.0,13.0"""))
  }

  @Test
  fun aMapItemLayerCarriesItsLookThroughTheCacheAndIntoTheSpec() {
    val item = obj(
      """{"data":{"layers":[{"id":"a","title":"A","visible":true,"opacity":0.7,
        "source":{"kind":"data-layer","itemId":"d1","layerKey":"pts"},
        "style":{"point":{"color":"#ff00ff","radius":5}},"renderer":{"kind":"simple"}}]}}""",
    )
    val (refs, _) = MapDescriptors.parseMapItem(item)
    assertNotNull(refs.single().look)
    val decoded = MapDescriptors.decode(obj(MapDescriptors.encode(MapDescriptor(refs, null, null))))
    val spec = MapDescriptors.orderLayers(decoded.layers, listOf(LocalLayer("d1", "pts", "Points", "point"))).single()
    assertEquals("#ff00ff", spec.paint.point.color)
    assertEquals(0.7, spec.paint.opacity, 0.0)
  }

  @Test
  fun aLayerTheMapDoesNotStyleKeepsThePlainLook() {
    val spec = MapDescriptors.orderLayers(emptyList(), listOf(LocalLayer("d1", "pts", "Points", "point"))).single()
    assertEquals(spec.color, spec.paint.point.color)
    assertEquals(LayerRenderer.Simple, spec.paint.renderer)
  }

  private val labelled = obj(
    """{
      "scale": {"labelsMinZoom": 12},
      "labels": {"enabled": true, "template": "Site {{site_id | upper}}: {{name}}", "size": 16, "color": "#222222",
                 "haloColor": "#eeeeee", "haloWidth": 2, "placement": "auto", "anchor": "bottom", "offsetX": 0.5, "offsetY": -1}
    }"""
  )

  @Test
  fun readsTheWebLabelSettings() {
    val l = WebMapStyles.parseLabels(labelled)!!
    assertEquals("Site {{site_id | upper}}: {{name}}", l.template)
    assertEquals(16.0, l.size, 0.0)
    assertEquals("#222222", l.color)
    assertEquals(2.0, l.haloWidth, 0.0)
    assertEquals("bottom", l.anchor)
    assertEquals(-1.0, l.offsetY, 0.0)
    assertEquals(12.0, l.minZoom!!, 0.0)
    assertNull(l.maxZoom)
    assertEquals(false, l.alongLine)
  }

  @Test
  fun smallSavedLabelsDrawAtTheFieldFloor() {
    val l = WebMapStyles.parseLabels(obj("""{"labels":{"enabled":true,"template":"{{name}}","size":10,"haloWidth":1}}"""))!!
    assertEquals(15.0, l.size, 0.0)
    assertEquals(2.0, l.haloWidth, 0.0)
  }

  @Test
  fun labelsOffOrEmptyMeanNoLabels() {
    assertNull(WebMapStyles.parseLabels(obj("""{"opacity":1}""")))
    assertNull(WebMapStyles.parseLabels(obj("""{"labels":{"enabled":false,"template":"{{name}}"}}""")))
    assertNull(WebMapStyles.parseLabels(obj("""{"labels":{"enabled":true,"template":"  "}}""")))
  }

  @Test
  fun labelTemplateBecomesATextExpression() {
    assertEquals(
      """["concat","Site ",["case",["==",["to-string",["get","site_id"]],"gratisgis:too-large-for-phone"],"",["upcase",["to-string",["get","site_id"]]]],": ",["case",["==",["to-string",["get","name"]],"gratisgis:too-large-for-phone"],"",["to-string",["get","name"]]]]""",
      WebMapStyles.labelTextExpression("Site {{site_id | upper}}: {{name}}").toString(),
    )
    assertEquals("""["concat",["case",["==",["to-string",["get","name"]],"gratisgis:too-large-for-phone"],"",["to-string",["get","name"]]]]""", WebMapStyles.labelTextExpression("{{ name }}").toString())
    assertEquals(JsonPrimitive("Plain"), WebMapStyles.labelTextExpression("Plain"))
    assertEquals(
      """["concat",["case",["==",["to-string",["get","pop"]],"gratisgis:too-large-for-phone"],"",["to-string",["to-number",["get","pop"]]]]]""",
      WebMapStyles.labelTextExpression("{{pop | number}}").toString(),
    )
  }

  @Test
  fun aLayerWithLabelsKeepsThemOnItsPaint() {
    val item = obj(
      """{"data":{"layers":[{"id":"a","title":"A","visible":true,
        "source":{"kind":"data-layer","itemId":"d1","layerKey":"pts"},
        "style":{"point":{"color":"#ff00ff"}},"labels":{"enabled":true,"template":"{{name}}"}}]}}"""
    )
    val (refs, _) = MapDescriptors.parseMapItem(item)
    val spec = MapDescriptors.orderLayers(refs, listOf(LocalLayer("d1", "pts", "Points", "point"))).single()
    assertEquals("{{name}}", spec.paint.labels!!.template)
    assertTrue(spec.visibilityLayerIds.contains(spec.labelId))
  }

  @Test
  fun glyphsComeFromThePortalOrigin() {
    assertEquals("https://demo.example.org/basemap/fonts/{fontstack}/{range}.pbf", OnlineLayers.glyphsUrl("https://demo.example.org/api/"))
  }
}
