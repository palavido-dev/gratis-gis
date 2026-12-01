# SPDX-License-Identifier: AGPL-3.0-or-later
"""Builds src/main/resources/fixtures/basemap.pmtiles.

A tiny vector basemap (one water polygon, one road line, one place
label point) for a few hundred metres around the fixture portal's
features, zoom 8 to 14. Run once; the output is checked in.

    pip install pmtiles mapbox-vector-tile
    python3 tools/build_fixture_pmtiles.py
"""
import gzip, math, os
import mapbox_vector_tile as mvt
from pmtiles.tile import Compression, TileType, zxy_to_tileid
from pmtiles.writer import write

W, S, E, N = -81.65, 38.34, -81.61, 38.38  # fixture extent
MIN_Z, MAX_Z = 8, 14
OUT = os.path.join(os.path.dirname(__file__), "..", "src", "main", "resources", "fixtures", "basemap.pmtiles")


def tile_xy(lon, lat, z):
    n = 2 ** z
    x = (lon + 180.0) / 360.0 * n
    y = (1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * n
    return x, y


def to_tile_coords(lon, lat, z, tx, ty):
    x, y = tile_xy(lon, lat, z)
    return [round((x - tx) * 4096), round((1 - (y - ty)) * 4096)]  # mapbox_vector_tile flips y


def tile_bytes(z, tx, ty):
    def ring(pts):
        return [to_tile_coords(lo, la, z, tx, ty) for lo, la in pts]
    water = [(-81.640, 38.345), (-81.625, 38.345), (-81.625, 38.355), (-81.640, 38.355), (-81.640, 38.345)]
    road = [(-81.648, 38.342), (-81.63, 38.36), (-81.612, 38.378)]
    place = (-81.63, 38.36)
    layers = [
        {"name": "water", "features": [{"geometry": {"type": "Polygon", "coordinates": [ring(water)]}, "properties": {"class": "lake"}}]},
        {"name": "transportation", "features": [{"geometry": {"type": "LineString", "coordinates": ring(road)}, "properties": {"class": "primary"}}]},
        {"name": "place", "features": [{"geometry": {"type": "Point", "coordinates": to_tile_coords(*place, z, tx, ty)}, "properties": {"name": "Fixture Town", "class": "town"}}]},
    ]
    return gzip.compress(mvt.encode(layers, default_options={"y_coord_down": False, "extents": 4096}), mtime=0)


tiles = {}
for z in range(MIN_Z, MAX_Z + 1):
    x0, y1 = tile_xy(W, S, z)
    x1, y0 = tile_xy(E, N, z)
    for tx in range(int(x0), int(x1) + 1):
        for ty in range(int(y0), int(y1) + 1):
            tiles[zxy_to_tileid(z, tx, ty)] = tile_bytes(z, tx, ty)

os.makedirs(os.path.dirname(OUT), exist_ok=True)
with write(OUT) as writer:
    for tid in sorted(tiles):
        writer.write_tile(tid, tiles[tid])
    cx, cy = (W + E) / 2, (S + N) / 2
    writer.finalize(
        {
            "tile_type": TileType.MVT,
            "tile_compression": Compression.GZIP,
            "min_zoom": MIN_Z,
            "max_zoom": MAX_Z,
            "min_lon_e7": int(W * 1e7), "min_lat_e7": int(S * 1e7),
            "max_lon_e7": int(E * 1e7), "max_lat_e7": int(N * 1e7),
            "center_zoom": 12,
            "center_lon_e7": int(cx * 1e7), "center_lat_e7": int(cy * 1e7),
        },
        {"name": "GratisGIS fixture basemap", "format": "pbf", "minzoom": MIN_Z, "maxzoom": MAX_Z,
         "vector_layers": [{"id": "water"}, {"id": "transportation"}, {"id": "place"}]},
    )
print(len(tiles), "tiles,", os.path.getsize(OUT), "bytes")
