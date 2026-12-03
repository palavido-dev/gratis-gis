// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.device.gnss

import java.time.Instant

/** A track as a GPX 1.1 file, the format every GIS and GPS tool reads. */
object GpxWriter {

  fun write(name: String, points: List<TrackPoint>): String = buildString {
    append("""<?xml version="1.0" encoding="UTF-8"?>""").append('\n')
    append("""<gpx version="1.1" creator="GratisGIS Field" xmlns="http://www.topografix.com/GPX/1/1">""").append('\n')
    append("  <trk>\n")
    append("    <name>").append(escape(name)).append("</name>\n")
    append("    <trkseg>\n")
    for (p in points) {
      append("      <trkpt lat=\"").append(p.lat).append("\" lon=\"").append(p.lon).append("\">")
      p.altitudeM?.let { append("<ele>").append(it).append("</ele>") }
      append("<time>").append(Instant.ofEpochMilli(p.fixAtMs)).append("</time>")
      append("</trkpt>\n")
    }
    append("    </trkseg>\n")
    append("  </trk>\n")
    append("</gpx>\n")
  }

  internal fun escape(s: String): String = buildString {
    for (c in s) {
      when (c) {
        '&' -> append("&amp;")
        '<' -> append("&lt;")
        '>' -> append("&gt;")
        '"' -> append("&quot;")
        '\'' -> append("&apos;")
        else -> if (c >= ' ' || c == '\n' || c == '\t') append(c)
      }
    }
  }
}
