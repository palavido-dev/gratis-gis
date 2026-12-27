# Third-party notices

GratisGIS. Copyright (C) 2026 Matt Palavido.
Licensed under AGPL-3.0-or-later; see [LICENSE](./LICENSE).

npm dependencies declare their own licenses in their package metadata
and are not repeated here. This file covers third-party materials that
are bundled in this repository or fetched into GratisGIS builds
outside of npm, with their licenses and provenance.

## iD editor tagging schema (OSM preset catalog)

- Source: [openstreetmap/id-tagging-schema](https://github.com/openstreetmap/id-tagging-schema)
- License: ISC (the preset JSON and code). The presets describe
  OpenStreetMap tagging, and any OSM data fetched with them is
  ODbL (see the OpenStreetMap entry below).
- What we ship: a converted snapshot committed at
  `apps/portal-web/content/osm/preset-catalog.json`. The committed
  snapshot was generated 2026-05-24 from upstream `main`; future
  syncs run `scripts/sync-osm-presets.mjs`, which pins an upstream
  release tag (currently `v7.0.1`) and records repo, ref, license,
  and generation time in the file's `source` block.

## DejaVu fonts (receipt PDFs)

- Source: [dejavu-fonts/dejavu-fonts](https://github.com/dejavu-fonts/dejavu-fonts), release 2.37
- License: Bitstream Vera Fonts license and the Arev Fonts license
  (both permissive; DejaVu's own changes are public domain). The full
  upstream text is in `apps/portal-api/content/fonts/LICENSE-DejaVu.txt`.
- What we ship: `apps/portal-api/content/fonts/DejaVuSans.ttf` and
  `DejaVuSans-Bold.ttf`, unmodified. Receipt PDFs embed only the glyphs
  they use, as subsets.

## MobileSAM ONNX decoder weights

- Source: the [MobileSAM](https://github.com/ChaoningZhang/MobileSAM)
  project.
- License: Apache-2.0.
- What we ship: nothing in the repository. The mask-decoder weights
  (`mobilesam-decoder.onnx`) are downloaded at portal-web image build
  time from this project's pinned model release
  (`models-mobilesam-v1`) and verified against a sha256 hash; see
  `apps/portal-web/Dockerfile`. They power the magic-outline tool in
  the browser via onnxruntime-web.

## DuckDB WASM extensions

- Source: the official DuckDB extension repository at
  `extensions.duckdb.org` ([DuckDB](https://duckdb.org/)).
- License: MIT.
- What we ship: nothing in the repository. The `spatial`, `parquet`,
  `json`, and `icu` WASM extensions are mirrored at portal-web image
  build time into `public/duckdb-ext/` so production visitors fetch
  them from the portal's own origin; see `apps/portal-web/Dockerfile`.

## Map point-symbol icons derived from lucide

- Source: [lucide](https://lucide.dev/) (`lucide-react`), ISC-licensed.
- What we ship: SVG bodies of selected lucide glyphs, extracted into
  the generated registry at
  `apps/portal-web/src/app/items/[id]/map/map-icons.ts` by
  `scripts/gen-map-icons.cjs`, used as map point symbols.

## Lucide icons in the Android field app

- Source: [lucide](https://lucide.dev/) (`lucide-static`), ISC-licensed.
- What we ship: about 45 glyphs converted from the SVGs to Android
  vector drawables in `clients/android/core/design/src/main/res/drawable/`
  (`ic_lucide_*.xml`, and the three tab icons). They give the app the
  same icon set as the portal and the field PWA.

## MapLibre Native for Android

- Source: [maplibre/maplibre-native](https://github.com/maplibre/maplibre-native)
- License: BSD-2-Clause.
- What we ship: the `org.maplibre.gl:android-sdk` library inside the
  Android field app (`clients/android/feature/map`), fetched from Maven
  Central at build time. It draws the map, the collection layers and the
  offline `pmtiles://` basemap. It needs no Google Play Services.

## OkHttp (Android field app)

- Source: [square/okhttp](https://github.com/square/okhttp)
- License: Apache-2.0.
- What we ship: `com.squareup.okhttp3:okhttp` inside the Android field
  app, fetched from Maven Central at build time. MapLibre Native and the
  Ktor client already bring it; the map module names it so it can add the
  sign-in header to the portal's vector tile requests.

## ZXing core

- Source: [zxing/zxing](https://github.com/zxing/zxing)
- License: Apache License 2.0.
- What we ship: the `com.google.zxing:core` library inside the Android
  field app (`clients/android/feature/camera`), fetched from Maven
  Central at build time. It reads the barcode and QR codes for a form's
  barcode question from camera frames on the device. It needs no Google
  Play Services.

## Android app tab icons derived from lucide

- Source: [lucide](https://lucide.dev/), ISC-licensed. Copyright (c)
  Lucide Icons and Contributors; some icons derive from Feather, MIT,
  Copyright (c) Cole Bemis.
- What we ship: the `list`, `map` and `send` glyphs as Android vector
  drawables in `clients/android/core/design/src/main/res/drawable/`.

## open-geocode

- Source: [open-geocode](https://github.com/open-geocode-rs/open-geocode),
  Apache License 2.0.
- What we ship: nothing in the repository. The portal-api image
  downloads the v1.0.0 release binary at build time (pinned by
  checksum) for the managed geocoder, with its LICENSE, NOTICE and
  THIRD-PARTY-LICENSES under `/usr/share/doc/open-geocode/`; see
  `apps/portal-api/Dockerfile`.
- Data it builds from: OpenStreetMap (ODbL), U.S. Census TIGER
  (public domain) and, when the admin turns it on, OpenAddresses
  sources (each under its own licence; open-geocode leaves out
  sources that forbid commercial use unless told otherwise).

## OpenStreetMap data

- Source: [OpenStreetMap](https://www.openstreetmap.org/) via the
  Overpass API (OSM overlays and the OSM toolset) and optionally a
  self-hosted Nominatim geocoder.
- License: Open Database License (ODbL). Data fetched from OSM
  carries the attribution "(c) OpenStreetMap contributors", which the
  map UI displays wherever OSM-derived layers render.

## Bundled sample data (Randolph County, West Virginia)

- Sources: WV GIS Technical Center (wvgis.wvu.edu) and WV DNR,
  redistributed under the mapWV Terms of Use (public domain for
  reuse), and USDA Forest Service National Forest System Trails data
  (a US federal public-domain work).
- What we ship: the one-click sample workspace content under
  `apps/portal-api/content/samples/randolph`. Full provenance,
  per-dataset caveats, and processing notes are in
  [docs/sample-data.md](./docs/sample-data.md).

## geomagnetism (World Magnetic Model)

- Source: the [geomagnetism](https://www.npmjs.com/package/geomagnetism)
  npm package, which bundles the NOAA World Magnetic Model coefficients.
- License: Apache-2.0.
- What we ship: the package, bundled into the field app, to correct the
  phone compass from magnetic to true north for "Navigate".

## GRDB.swift (iOS field app)

- Source: [groue/GRDB.swift](https://github.com/groue/GRDB.swift)
- License: MIT. Copyright (C) 2015-2025 Gwendal Roué.
- What we ship: the SQLite toolkit inside the iOS field app
  (`clients/ios`), fetched by Swift Package Manager at build time and
  pinned in `clients/ios/project.yml`.

## MapLibre Native for iOS

- Source: [maplibre/maplibre-gl-native-distribution](https://github.com/maplibre/maplibre-gl-native-distribution)
- License: BSD-2-Clause. Copyright (c) 2021 MapLibre contributors;
  portions (c) 2018-2021 MapTiler.com.
- What we ship: the map library inside the iOS field app, fetched by Swift
  Package Manager and pinned in `clients/ios/project.yml`.

## re2js (field engine, both field apps)

- Source: [le0pard/re2js](https://github.com/le0pard/re2js)
- License: MIT. Copyright (c) 2023 Oleksii Vasyliev.
- What we ship: bundled into `packages/field-engine`'s JavaScript file,
  which both the Android and iOS apps run. It checks form answer patterns.

## Lucide icons in the iOS field app

- Source: [lucide](https://lucide.dev/), ISC-licensed. Copyright (c)
  Lucide Icons and Contributors; some icons derive from Feather, MIT,
  Copyright (c) Cole Bemis.
- What we ship: the same glyphs as the Android app, converted into the
  asset catalog at `clients/ios/GratisField/Assets.xcassets/Lucide/`.
