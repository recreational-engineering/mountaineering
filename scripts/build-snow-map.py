"""Snow cover of the Alps from the newest clear Sentinel-2 images, as map tiles.

    python scripts/build-snow-map.py <out> <state> <check.json> [<west,south,east,north>]

Writes <out>/index.json with the list of tiles, and <out>/{z}/{x}/{y}.bin, gzipped: the number of
days in the tile (1 byte), each as days since 1970 (2 bytes, little endian), and 512 x 512 pixels of
one byte. 0 is unknown (cloud, deep shadow, lake), otherwise 1 + 2 * day + snow, where day counts in
the tile's days and snow is 0 or 1. <state> keeps the images already read between runs. The check
holds untouched image values at some places, with which the tests compare the tiles.
"""

import base64
import gzip
import json
import math
import os
import re
import shutil
import sys
import urllib.request
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

os.environ.update(GDAL_DISABLE_READDIR_ON_OPEN='EMPTY_DIR', GDAL_HTTP_MAX_RETRY='4', GDAL_HTTP_RETRY_DELAY='2')
import numpy as np
import rasterio
from rasterio.enums import Resampling
from rasterio.warp import transform
from rasterio.windows import Window

BUCKET = 'https://sentinel-cogs.s3.us-west-2.amazonaws.com'
W, S, E, N = 5.0, 43.6, 16.6, 48.2
MAX_AGE_DAYS = 30
CELL = 40
SIZE = 109800 // CELL
MIN_ZOOM, MAX_ZOOM, PX = 6, 11, 512
EPOCH = datetime(1970, 1, 1)
# Set for each run so that a day and a class fit into one byte
FIRST_DAY = 0
UNKNOWN, BARE, SNOW, DARK = 0, 1, 2, 3
# Classes of the images themselves: no data, defect, cloud and its shadow
HIDDEN = (0, 1, 3, 8, 9, 10)
# Changes with the rules below, so that no image read by older ones is used
RULES = 'v3'


def square_name(zone, x, y):
    column = {1: 'ABCDEFGH', 2: 'JKLMNPQR', 0: 'STUVWXYZ'}[zone % 3][int(x // 100_000) - 1]
    return column + 'ABCDEFGHJKLMNPQRSTUV'[(int(y // 100_000) + (0 if zone % 2 else 5)) % 20]


def squares():
    """Sentinel-2's 100 km squares in the area, as (zone, name)."""
    found = {}
    for zone, west, east in ((31, W, min(E, 6)), (32, max(W, 6), min(E, 12)), (33, max(W, 12), E)):
        for lng in np.arange(west + 0.05, east, 0.2):
            for lat in np.arange(S, N, 0.2):
                (x,), (y,) = transform('EPSG:4326', f'EPSG:326{zone}', [lng], [lat])
                found[(zone, square_name(zone, x, y))] = True
    return list(found)


def scenes(square, today):
    """Image names of the last weeks, the newest first."""
    zone, name = square
    oldest = (today - timedelta(days=MAX_AGE_DAYS)).strftime('%Y%m%d')
    months = {((today - timedelta(days=d)).year, (today - timedelta(days=d)).month) for d in (0, 15, MAX_AGE_DAYS)}
    out = set()
    for year, month in months:
        for band in 'TU':  # Squares on the 48th parallel are listed under one of the two
            prefix = f'sentinel-s2-l2a-cogs/{zone}/{band}/{name}/{year}/{month}/'
            with urllib.request.urlopen(f'{BUCKET}/?list-type=2&delimiter=/&prefix={prefix}', timeout=60) as r:
                out |= {prefix + s for s in re.findall(r'(S2[A-Z]_[^/<]+_L2A)/', r.read().decode())}
    day = lambda s: s.split('_')[-3]
    return sorted((s for s in out if day(s) >= oldest), key=lambda s: (day(s), s), reverse=True)


def day_of(scene):
    """Days since 1970."""
    return (datetime.strptime(scene.split('_')[-3], '%Y%m%d') - EPOCH).days


def read(scene, band, how):
    with rasterio.open(f'/vsicurl/{BUCKET}/{scene}/{band}.tif') as src:
        return src.read(1, out_shape=(SIZE, SIZE), resampling=how)


def widen(mask, by):
    """Grows a mask by some pixels to every side."""
    for axis in (0, 1):
        total = np.cumsum(np.pad(mask, [(by + 1, by) if a == axis else (0, 0) for a in (0, 1)]), axis=axis, dtype=np.int32)
        hi, lo = [slice(None)] * 2, [slice(None)] * 2
        hi[axis], lo[axis] = slice(2 * by + 1, None), slice(None, -(2 * by + 1))
        mask = total[tuple(hi)] > total[tuple(lo)]
    return mask


def classify(scl, green, swir):
    """Snow is bright in green light and dark in the short infrared, in the sun and in the shadow."""
    green, swir = green.astype(np.float32) / 1e4, swir.astype(np.float32) / 1e4
    index = (green - swir) / np.maximum(green + swir, 1e-3)
    out = np.where((index > 0.4) & (green > 0.05), SNOW, BARE).astype(np.uint8)
    # Clouds are bright in both, and many are missing in ESA's classes. The thin edges around them mislead too
    cloud = np.isin(scl, (3, 8, 9, 10)) | ((green > 0.25) & (swir > 0.18) & (index < 0.4))
    out[(green < 0.03) & (swir < 0.03)] = DARK
    out[(scl == 6) & (green < 0.2)] = DARK  # Water
    out[widen(cloud, 3) | (scl == 0) | (scl == 1)] = UNKNOWN
    return out


def compose(square, today, state):
    """The newest clear value of each cell, as days since FIRST_DAY * 4 + class, and the images used."""
    newest = np.zeros((SIZE, SIZE), np.uint8)
    used = []
    done = np.zeros((SIZE, SIZE), bool)
    dark = np.zeros((SIZE, SIZE), np.uint8)
    for scene in scenes(square, today):
        file = state / RULES / f'{scene.split("/")[-1]}.npz'
        if file.exists():
            values = np.load(file)['v']
        else:
            scl = read(scene, 'SCL', Resampling.nearest)
            if (~np.isin(scl, HIDDEN) & ~done).mean() < 0.01:
                continue
            values = classify(scl, read(scene, 'B03', Resampling.average), read(scene, 'B11', Resampling.average))
            file.parent.mkdir(parents=True, exist_ok=True)
            np.savez_compressed(file.with_suffix('.tmp.npz'), v=values)
            file.with_suffix('.tmp.npz').rename(file)
        day = day_of(scene) - FIRST_DAY
        fill = (newest == 0) & ((values == BARE) | (values == SNOW))
        newest[fill] = day * 4 + values[fill]
        # One dark image may show the shadow of a cloud. Three mean water or ground that is always dark
        dark += values == DARK
        done = (newest > 0) | (dark >= 3)
        used.append(scene)
        if done.mean() > 0.985:
            break
    return newest, used


def compose_safely(args):
    square, today, state = args
    for attempt in range(3):
        try:
            return square, *compose(square, today, state)
        except Exception as error:  # A square without images leaves a gap, and the next run tries again
            print(square, attempt, repr(error)[:200], flush=True)
    return square, None, []


def lng_lat(z, x, y, cells):
    """Positions of evenly spaced points over a tile, both ends included."""
    f = np.linspace(0, 1, cells + 1)
    lng = (x + f) / 2**z * 360 - 180
    lat = np.degrees(np.arctan(np.sinh(np.pi * (1 - 2 * (y + f) / 2**z))))
    return np.meshgrid(lng, lat)


def pixel_grid(corner):
    """Bilinear values at the pixel centres from a coarse grid."""
    n = corner.shape[0] - 1
    p = (np.arange(PX) + 0.5) / PX * n
    i = np.minimum(p.astype(int), n - 1)
    f = p - i
    rows = corner[i] * (1 - f)[:, None] + corner[i + 1] * f[:, None]
    return rows[:, i] * (1 - f) + rows[:, i + 1] * f


MOSAIC = {}


def finest_tile(tile):
    x, y = tile
    lng, lat = lng_lat(MAX_ZOOM, x, y, 8)
    best = np.zeros((PX, PX), np.uint8)
    for zone in (31, 32, 33):
        near = {k: v for k, v in MOSAIC.items() if k[0] == zone}
        if not near or lng.max() < zone * 6 - 187.5 or lng.min() > zone * 6 - 178.5:
            continue
        east, north = transform('EPSG:4326', f'EPSG:326{zone}', lng.ravel(), lat.ravel())
        east, north = (pixel_grid(np.array(v).reshape(lng.shape)) for v in (east, north))
        for (_, left, top), values in near.items():
            if east.max() < left or east.min() > left + SIZE * CELL or north.max() < top - SIZE * CELL or north.min() > top:
                continue
            col, row = ((east - left) // CELL).astype(int), ((top - north) // CELL).astype(int)
            inside = (col >= 0) & (col < SIZE) & (row >= 0) & (row < SIZE)
            if inside.any():
                here = np.zeros_like(best)
                here[inside] = values[row[inside], col[inside]]
                # Overlapping squares hold the same images, so the newer day wins
                best = np.maximum(best, here)
    return tile, best


def halve(values):
    """Every second pixel both ways. An average would invent days, and this keeps the share of snow."""
    return values[1::2, ::2]


def pack(values):
    """A tile as it is published."""
    days = sorted({int(d) for d in np.unique(values >> 2) if d}, reverse=True)
    codes = np.zeros(max(days) + 1, np.uint8)
    for i, day in enumerate(days):
        codes[day] = 1 + 2 * i
    pixels = np.where(values > 0, codes[values >> 2] + (values & 3 == SNOW), 0).astype(np.uint8)
    head = bytes([len(days)]) + np.array([FIRST_DAY + d for d in days], '<u2').tobytes()
    return gzip.compress(head + pixels.tobytes(), 6, mtime=0)


def pixel_of(lng, lat, z):
    n = 2**z * PX
    x = (lng + 180) / 360 * n
    y = (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n
    return int(x), int(y)


def raw_values(place, used):
    """Untouched values of the newest images at 24 x 24 spots within 400 m, like spotsAround() in the tests."""
    d_lat = 400 / 111_200
    d_lng = d_lat / math.cos(math.radians(place['lat']))
    at = [2 * i / 23 - 1 for i in range(24)]
    lng = [place['lng'] + d_lng * e for _ in at for e in at]
    lat = [place['lat'] + d_lat * n for n in at for _ in at]
    images = []
    for scene in sorted(used, key=lambda s: s.split('_')[-3], reverse=True):
        zone = scene.split('/')[1]
        east, north = transform('EPSG:4326', f'EPSG:326{zone}', lng, lat)
        entry = {'day': day_of(scene)}
        for name, band in (('scl', 'SCL'), ('green', 'B03'), ('swir', 'B11')):
            with rasterio.open(f'/vsicurl/{BUCKET}/{scene}/{band}.tif') as src:
                cell = src.transform.a
                cols = [int((x - src.transform.c) // cell) for x in east]
                rows = [int((src.transform.f - y) // cell) for y in north]
                if min(cols + rows) < 0 or max(cols + rows) >= src.width:
                    break
                c0, r0 = min(cols), min(rows)
                data = src.read(1, window=Window(c0, r0, max(cols) - c0 + 1, max(rows) - r0 + 1))
                entry[name] = [int(data[r - r0, c - c0]) for r, c in zip(rows, cols)]
        if 'swir' in entry and any(entry['scl']):
            images.append(entry)
        if len(images) == 6:
            break
    return images


def write_check(file, used, levels):
    places = json.loads((Path(__file__).parent / '../src/__tests__/fixtures/forecast-check.json').read_text())['places']
    places = [{k: p[k] for k in ('name', 'lng', 'lat')} for p in places if W < p['lng'] < E and S < p['lat'] < N]
    tiles = {}
    for place in places:
        square = [s for s in used if s.split('/')[1:4] in place_squares(place)]
        place['images'] = raw_values(place, square)
        for z, level in levels.items():
            px, py = pixel_of(place['lng'], place['lat'], z)
            reach = max(3, math.ceil(1500 * 2**z * PX / (40_075_017 * math.cos(math.radians(place['lat'])))))
            for (x, y), values in level.items():
                x0, y0 = px - x * PX, py - y * PX
                if -reach < x0 < PX + reach and -reach < y0 < PX + reach:
                    kept = tiles.setdefault((z, x, y), np.zeros_like(values))
                    box = slice(max(0, y0 - reach), max(0, y0 + reach)), slice(max(0, x0 - reach), max(0, x0 + reach))
                    kept[box] = values[box]
    packed = {f'{z}/{x}/{y}': base64.b64encode(pack(v)).decode() for (z, x, y), v in tiles.items() if v.any()}
    file.write_text(json.dumps({'places': places, 'tiles': packed}, separators=(',', ':')))


def place_squares(place):
    zone = int((place['lng'] + 180) // 6) + 1
    (x,), (y,) = transform('EPSG:4326', f'EPSG:326{zone}', [place['lng']], [place['lat']])
    name = square_name(zone, x, y)
    return [[str(zone), band, name] for band in 'TU']


def main():
    out, state, check = (Path(arg) for arg in sys.argv[1:4])
    today = datetime.now(timezone.utc).replace(tzinfo=None)
    global FIRST_DAY
    FIRST_DAY = (today - EPOCH).days - MAX_AGE_DAYS - 2
    if len(sys.argv) > 4:
        global W, S, E, N
        W, S, E, N = map(float, sys.argv[4].split(','))
    todo = squares()
    print(len(todo), 'squares', flush=True)
    used = []
    with ThreadPoolExecutor(6) as pool:
        for (zone, name), values, files in pool.map(compose_safely, [(s, today, state) for s in todo]):
            used += files
            if values is None or not values.any():
                continue
            column = {1: 'ABCDEFGH', 2: 'JKLMNPQR', 0: 'STUVWXYZ'}[zone % 3].index(name[0]) + 1
            row = ('ABCDEFGHJKLMNPQRSTUV'.index(name[1]) - (0 if zone % 2 else 5)) % 20 + 40
            MOSAIC[(zone, column * 100_000, (row + 1) * 100_000 + 40)] = values
    if not MOSAIC:
        sys.exit('No image could be read')

    names = {scene.split('/')[-1] for scene in used}
    for file in (state / RULES).glob('*.npz'):
        if file.stem not in names:
            file.unlink()
    print(len(used), 'images', flush=True)

    x0, x1 = (int((lng + 180) / 360 * 2**MAX_ZOOM) for lng in (W, E))
    y0, y1 = (int((1 - np.arcsinh(np.tan(np.radians(lat))) / np.pi) / 2 * 2**MAX_ZOOM) for lat in (N, S))
    tiles = [(x, y) for x in range(x0, x1 + 1) for y in range(y0, y1 + 1)]
    with ProcessPoolExecutor(os.cpu_count()) as pool:
        level = {t: v for t, v in pool.map(finest_tile, tiles, chunksize=16) if v.any()}
    fresh = out.with_name(out.name + '.new')
    shutil.rmtree(fresh, ignore_errors=True)
    levels, listed = {}, {}
    total = 0
    newest = max(int(v.max()) >> 2 for v in level.values())
    for z in range(MAX_ZOOM, MIN_ZOOM - 1, -1):
        levels[z], listed[z] = level, {}
        for (x, y), values in sorted(level.items()):
            file = fresh / f'{z}/{x}/{y}.bin'
            file.parent.mkdir(parents=True, exist_ok=True)
            data = pack(values)
            file.write_bytes(data)
            total += len(data)
            listed[z].setdefault(x, []).append(y)
        parents = {}
        for (x, y), values in level.items():
            parent = parents.setdefault((x // 2, y // 2), np.zeros((PX, PX), np.uint8))
            half = PX // 2
            parent[y % 2 * half : y % 2 * half + half, x % 2 * half : x % 2 * half + half] = halve(values)
        level = {t: v for t, v in parents.items() if v.any()}
    index = {
        'v': 1,
        'createdAt': today.isoformat(timespec='seconds') + 'Z',
        'newest': (EPOCH + timedelta(days=FIRST_DAY + newest)).strftime('%Y-%m-%d'),
        'tiles': listed,
    }
    (fresh / 'index.json').write_text(json.dumps(index, separators=(',', ':')))
    write_check(check, used, levels)
    shutil.rmtree(out, ignore_errors=True)
    fresh.rename(out)
    print(len(tiles), 'tiles,', round(total / 1e6, 1), 'MB, newest', index['newest'], flush=True)


if __name__ == '__main__':
    main()
