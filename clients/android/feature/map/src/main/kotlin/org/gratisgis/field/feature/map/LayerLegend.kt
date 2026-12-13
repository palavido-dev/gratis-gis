// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

/** One row of a layer's legend: a CSS colour (null for the "other" row) and the words for it. */
data class LegendClass(val color: String?, val label: String)

/**
 * The classes a layer is drawn by, for the Layers list. [classes] is empty for a single symbol.
 * Same rows and words as the portal map legend (`map/legend.tsx`) and the PWA field app; iOS builds the same.
 */
data class LayerLegend(val field: String?, val classes: List<LegendClass>) {
  companion object {
    /** More classes than this fold behind "Show all". */
    const val COLLAPSED_ROWS = 5

    val SINGLE = LayerLegend(null, emptyList())

    /** [otherLabel] words the catch-all row of a unique-values layer ("other"). */
    fun of(paint: LayerPaint, otherLabel: String): LayerLegend = when (val r = paint.renderer) {
      LayerRenderer.Simple -> SINGLE
      is LayerRenderer.UniqueValues ->
        if (r.field.isBlank() || r.categories.isEmpty()) SINGLE
        else LayerLegend(
          r.field,
          r.categories.map { LegendClass(it.second, it.first.ifEmpty { "(empty)" }) } + LegendClass(null, otherLabel),
        )
      is LayerRenderer.ClassBreaks -> {
        val n = WebMapStyles.normalizeClassBreaks(r.stops, r.colors)
        if (r.field.isBlank() || n == null) SINGLE
        else LayerLegend(
          r.field,
          n.second.mapIndexed { i, color ->
            LegendClass(
              color,
              when (i) {
                0 -> "< ${num(n.first[0])}"
                n.second.size - 1 -> "≥ ${num(n.first.last())}"
                else -> "${num(n.first[i - 1])} to < ${num(n.first[i])}"
              },
            )
          },
        )
      }
      is LayerRenderer.TimeBins ->
        if (r.field.isBlank() || r.boundaries.isEmpty() || r.binColors.size != r.boundaries.size + 1) SINGLE
        else LayerLegend(
          r.field,
          r.binColors.mapIndexed { i, color ->
            LegendClass(
              color,
              when (i) {
                0 -> "< ${r.boundaries[0]}"
                r.binColors.size - 1 -> "≥ ${r.boundaries.last()}"
                else -> "${r.boundaries[i - 1]} to < ${r.boundaries[i]}"
              }.let { range -> paint.timeBinLabels.getOrNull(i)?.takeIf { it.isNotBlank() } ?: range },
            )
          },
        )
    }

    /** A number the way the web prints it: 10 not 10.0. */
    private fun num(d: Double): String = if (d == Math.rint(d) && Math.abs(d) < 1e15) d.toLong().toString() else d.toString()
  }
}
