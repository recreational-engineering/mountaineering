"""Prepares the 1-2 km MeteoSwiss forecast as small static files for the weather overlays.

Reads the raw ICON-CH1 (1 km, about 33 h) and ICON-CH2 (2 km, 120 h) runs that Open-Meteo
republishes on AWS Open Data, puts them on the app's fixed lattice (src/data/surface-weather.ts)
and writes one file per lattice level, tile and local day, and one file per day for the clouds.
`src/data/forecast-files.ts` reads them.

A coarser level holds averages of the next finer one. Zooming out therefore only blurs the
overlays, and never shows another value than the finer data has there. Temperature and snow heights
also make up for blur that the drawing adds, see `coarser_sharp`.

Runs in the deploy workflow only:
  pip install -r scripts/requirements-forecast.txt
  python scripts/build-forecast-files.py dist/forecast [check.json]

`check.json` receives raw model values for a few places, read separately from the files above, and
the files that the app needs for these places. The tests compare the overlays with them.

omfiles is GPL-2.0-only. It is used here as a build tool and is never part of the web app.
Sources: MeteoSwiss and DWD, CC BY 4.0, through Open-Meteo.
"""
import base64
import gzip
import json
import os
import sys
import tempfile
from collections import defaultdict, deque
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from threading import Lock
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

import numpy as np
import omfiles

BUCKET = 'https://openmeteo.s3.amazonaws.com'
UTC = timezone.utc
# The whole map lies in this time zone, and the app labels hours the same way
LOCAL = ZoneInfo('Europe/Zurich')
DAYS = 5
# Hour 24 is the first hour of the next day, so that a day can be blended up to midnight
STEPS = 25
# The 1 km forecast fades into the 2 km forecast over its last hours instead of jumping
FADE_H = 4

# Must match the lattice in src/data/surface-weather.ts
WEST, SOUTH, EAST, NORTH = 4.5, 43.5, 17.5, 48.5
FINEST = 7
COLS, ROWS = 1024, 640
LEVELS = (2, 3, 4, 5, 6, 7)
TILE = 32

# Must match src/data/forecast-files.ts. Code 0 means "no value" everywhere.
VERSION = 4
TEMP_STEP = 0.2
HEIGHT_STEP = 10
CLOUD_LEVEL = 5
CLOUD_ALTITUDE_LEVEL = 4
# Pressure levels with their altitude in the standard atmosphere, as in src/data/cloud-forecast.ts
PRESSURE_LEVELS = ((950, 540), (900, 990), (850, 1460), (800, 1950), (700, 3010), (600, 4200), (500, 5570))
# From this relative humidity on, a pressure level has cloud (Sundqvist et al., 1989)
CLOUD_FROM_HUMIDITY = 0.75

LAPSE_C_PER_M = 0.0065
# Must match LIGHTNING_CAPE in src/data/surface-weather.ts
LIGHTNING_CAPE = 800
SNOW_CM_PER_MM = 0.7
# Rain turns into snow gradually around the snowfall limit
SNOW_MIX_M = 200
# Hours before today that the snow quality looks back, as in src/data/weather-grid.ts
HISTORY_H = 72

SNOW_VARIABLES = ('temperature_2m', 'precipitation', 'snowfall_height', 'snow_depth')
VARIABLES = SNOW_VARIABLES + (
    'cloud_cover', 'cloud_cover_low', 'cloud_cover_mid', 'cloud_cover_high', 'cape',
    'wind_u_component_10m', 'wind_v_component_10m',
)

# Same places as in src/__tests__/fixtures/overlay-locations.json
PLACES = (
    ('Zugspitze', 47.4211, 10.9854),
    ('Innsbruck', 47.2692, 11.4041),
    ('Aachensee', 47.4567, 11.7072),
    ('Kitzsteinhorn', 47.1881, 12.6875),
    ('Matterhorn', 45.9766, 7.6585),
)
# Warning regions of these places and the files that hold their bulletins
REGIONS = {'DE-BY-30': 'DE-BY', 'AT-07-14-04': 'AT-07', 'AT-07-04-02': 'AT-07', 'AT-05-10': 'AT-05', 'CH-4222': 'CH'}
CHECK_HOURS = (6, 12, 18)
# Forecast points kept on each side of a place, on every level
CHECK_POINTS = 7

downloads = tempfile.TemporaryDirectory(prefix='forecast-')
locks = defaultdict(Lock)
# Runs appear hour by hour, maybe while this script works. An hour keeps the run that it got first,
# or the raw values for the tests would come from another run than the files.
chosen_runs = {}


def open_raw(key):
    """A raw file, downloaded once. None if it does not exist."""
    path = os.path.join(downloads.name, key.replace('/', '_'))
    with locks[key]:
        if not os.path.exists(path):
            try:
                with urlopen(f'{BUCKET}/{key}', timeout=60) as res:
                    data = res.read()
            except HTTPError as err:
                if err.code in (403, 404):
                    return None
                raise
            with open(f'{path}.part', 'wb') as f:
                f.write(data)
            os.replace(f'{path}.part', path)
    return omfiles.OmFileReader(path)


def read(key, names=None):
    """One array, or a dict of the named arrays, from a raw file. None if it does not exist."""
    reader = open_raw(key)
    if reader is None:
        return None
    if names is None:
        return reader[:]
    return {n: reader.get_child_by_name(n)[:] for n in names}


def raw_key(model, run, valid):
    return f'data_spatial/{model}/{run:%Y/%m/%d/%H%M}Z/{valid:%Y-%m-%dT%H%M}.om'


def lattice(step=1):
    """Longitude and latitude of the lattice points."""
    lng = WEST + (EAST - WEST) * np.arange(0, COLS + 1, step) / COLS
    lat = SOUTH + (NORTH - SOUTH) * np.arange(0, ROWS + 1, step) / ROWS
    return np.meshgrid(lng, lat)


class Model:
    """A MeteoSwiss model on its rotated grid (origin 47 N, 10 E)."""

    def __init__(self, name, step, shape, run_every_h, length_h):
        self.name, self.step, self.shape = name, step, shape
        self.run_every_h, self.length_h = run_every_h, length_h
        lng, lat = lattice()
        y, x = rotated(lat, lng)
        j, i = (y + 4.06) / step, (x + 6.46) / step
        self.inside = (j >= 0) & (i >= 0) & (j <= shape[0] - 1) & (i <= shape[1] - 1)
        self.j0 = np.clip(np.floor(j), 0, shape[0] - 2).astype(int)
        self.i0 = np.clip(np.floor(i), 0, shape[1] - 2).astype(int)
        self.fj, self.fi = (j - self.j0).astype(np.float32), (i - self.i0).astype(np.float32)
        self.height = fill_water(read(f'data/{name}/static/HSURF.om'))

    def to_lattice(self, grid):
        j, i, fj, fi = self.j0, self.i0, self.fj, self.fi
        out = (grid[j, i] * (1 - fi) + grid[j, i + 1] * fi) * (1 - fj) + (
            grid[j + 1, i] * (1 - fi) + grid[j + 1, i + 1] * fi
        ) * fj
        return np.where(self.inside, out, np.nan).astype(np.float32)


def rotated(lat, lng):
    la, lo = np.radians(lat), np.radians(lng - 10)
    s, c = np.sin(np.radians(47)), np.cos(np.radians(47))
    y = np.arcsin(np.sin(la) * c - np.cos(la) * np.cos(lo) * s)
    x = np.arctan2(np.cos(la) * np.sin(lo), np.cos(la) * np.cos(lo) * c + np.sin(la) * s)
    return np.degrees(y), np.degrees(x)


def fill_water(height):
    """Lakes and sea have no height in the model; give them the lowest one next to them."""
    height = np.where(height < -500, np.nan, height).astype(np.float32)
    for _ in range(60):
        gaps = np.isnan(height)
        if not gaps.any():
            break
        padded = np.pad(height, 1, constant_values=np.nan)
        around = np.stack([
            padded[1 + dj:padded.shape[0] - 1 + dj, 1 + di:padded.shape[1] - 1 + di]
            for dj in (-1, 0, 1) for di in (-1, 0, 1)
        ])
        lowest = np.where(np.isnan(around), np.inf, around).min(axis=0)
        height = np.where(gaps & np.isfinite(lowest), lowest, height)
    return np.nan_to_num(height, nan=0)


def newest_run(model, valid):
    """The newest run with a forecast for an hour, always the same one for an hour."""
    key = model.name, valid
    if key not in chosen_runs:
        chosen_runs[key] = find_newest_run(model, valid)
    return chosen_runs[key]


def find_newest_run(model, valid):
    """A run's first hour has no precipitation yet, so it does not count."""
    last = min(valid - timedelta(hours=1), datetime.now(UTC))
    run = last.replace(minute=0, second=0, microsecond=0, hour=last.hour - last.hour % model.run_every_h)
    for _ in range(6):
        if open_raw(raw_key(model.name, run, valid)) is not None:
            return run
        run -= timedelta(hours=model.run_every_h)
    return None


def last_hour(name, run_every_h, length_h):
    """The newest complete run and the last hour that it covers."""
    now = datetime.now(UTC)
    run = now.replace(minute=0, second=0, microsecond=0, hour=now.hour - now.hour % run_every_h)
    for _ in range(6):
        valid = run + timedelta(hours=length_h)
        try:
            with urlopen(Request(f'{BUCKET}/{raw_key(name, run, valid)}', method='HEAD'), timeout=60):
                return run, valid
        except HTTPError as err:
            if err.code not in (403, 404):
                raise
        run -= timedelta(hours=run_every_h)
    raise SystemExit(f'No recent run of {name}')


def snow_planes(model, raw, ground):
    """What the snow quality is derived from: temperature at the ground, rain and snow."""
    to = model.to_lattice
    sea_level = to(raw['temperature_2m'] + LAPSE_C_PER_M * model.height)
    water = np.maximum(to(raw['precipitation']), 0)
    limit = to(np.nan_to_num(raw['snowfall_height'], nan=0))
    share = np.clip((ground - limit + SNOW_MIX_M) / (2 * SNOW_MIX_M), 0, 1)
    return sea_level, water, water * share, to(raw['snow_depth']) * 100, share


def planes_of(model, raw, ground):
    """One hour on the lattice in real units, one plane per value. NaN outside the model."""
    to = model.to_lattice
    sea_level, water, snow, depth, share = snow_planes(model, raw, ground)
    u, v = to(raw['wind_u_component_10m']) * 3.6, to(raw['wind_v_component_10m']) * 3.6
    return {
        'sea_level': sea_level, 'water': water, 'speed': np.hypot(u, v), 'u': u, 'v': v,
        'cloud': to(raw['cloud_cover']), 'snow': snow,
        'lightning': np.where(model.inside, to(raw['cape']) >= LIGHTNING_CAPE, np.nan).astype(np.float32) * 100,
        'depth': depth,
        'snow_share': share * 100,
        **{k: to(raw[f'cloud_cover_{k}']) for k in ('low', 'mid', 'high')},
    }


class SnowQuality:
    """The score of src/data/snow-quality.ts for the whole lattice, hour by hour."""

    def __init__(self):
        shape = (ROWS + 1, COLS + 1)
        self.age = np.full(shape, 96, np.float32)
        self.fresh = deque(maxlen=72)
        self.rain = deque(maxlen=24)
        self.temp = deque(maxlen=24)

    def advance(self, temp, water, snow, depth):
        zero = np.nan_to_num
        fresh = zero(snow) * SNOW_CM_PER_MM
        self.fresh.append(fresh)
        self.rain.append(zero(water - snow))
        self.temp.append(zero(temp))
        fresh = [*self.fresh]
        last6, last24, last72 = sum(fresh[-6:]), sum(fresh[-24:]), sum(fresh)
        unknown = np.isnan(snow)
        self.new = {
            'fresh24': np.where(unknown, np.nan, last24).astype(np.float32),
            'fresh72': np.where(unknown, np.nan, last72).astype(np.float32),
        }
        snows = (fresh[-1] >= 0.5) | ((fresh[-1] > 0.005) & (last6 >= 2))
        self.age = np.where(snows, 0, np.minimum(240, self.age + 1)).astype(np.float32)
        base = 100 * np.exp(-self.age / 72) + np.minimum(30, last24 * 1.2) + np.minimum(15, last72 * 0.3)
        score = np.minimum(100, base * np.where(depth < 15, 0.65 + 0.35 * depth / 15, 1))
        score = score - np.minimum(55, sum(self.rain) * 12)
        score = score - np.clip(np.max(np.stack([*self.temp]), axis=0) * 5.5, 0, 45)
        score = np.where(depth < 2, 0, np.clip(score, 1, 100))
        return np.where(np.isnan(depth), np.nan, score).astype(np.float32)


def coarser(fine):
    """The next coarser level: each point is the weighted mean of the points around it."""
    padded = np.pad(fine, [(0, 0)] * (fine.ndim - 2) + [(1, 1), (1, 1)], constant_values=np.nan)
    rows, cols = fine.shape[-2], fine.shape[-1]
    total = np.zeros((*fine.shape[:-2], (rows + 1) // 2, (cols + 1) // 2), np.float32)
    weight = np.zeros_like(total)
    for dj, wj in ((-1, 1), (0, 2), (1, 1)):
        for di, wi in ((-1, 1), (0, 2), (1, 1)):
            part = padded[..., 1 + dj:1 + dj + rows:2, 1 + di:1 + di + cols:2]
            known = ~np.isnan(part)
            total += np.where(known, part, 0) * (wj * wi)
            weight += known * (wj * wi)
    out = total / np.maximum(weight, 1)
    return np.where(np.isnan(fine[..., ::2, ::2]), np.nan, out).astype(np.float32)


def drawn_between(coarse, shape):
    """What the app draws at the points of the next finer level: straight lines between coarse points."""
    out = np.repeat(np.repeat(coarse, 2, axis=-2), 2, axis=-1)[..., :shape[-2], :shape[-1]]
    out[..., 1:-1:2, :] = (out[..., :-2:2, :] + out[..., 2::2, :]) / 2
    out[..., 1:-1:2] = (out[..., :-2:2] + out[..., 2::2]) / 2
    return out


def coarser_sharp(fine):
    """The coarser level whose drawn picture comes closest to the finer one.

    Plain averages are blurred a second time when the app draws lines between them. Near high peaks
    that alone shifted the temperature by half a degree when zooming out, more or less with the weather.
    """
    out = coarser(fine)
    for _ in range(4):
        out += np.nan_to_num(coarser(fine - drawn_between(out, fine.shape)))
    # Never beyond the finer values around the point, so that no snow appears where there is none
    around = np.pad(fine, [(0, 0)] * (fine.ndim - 2) + [(1, 1), (1, 1)], constant_values=np.nan)
    rows, cols = fine.shape[-2:]
    lowest, highest = np.full_like(out, np.inf), np.full_like(out, -np.inf)
    for dj in range(3):
        for di in range(3):
            part = around[..., dj:dj + rows:2, di:di + cols:2]
            lowest, highest = np.fmin(lowest, part), np.fmax(highest, part)
    return np.clip(out, lowest, highest)


def coarser_quality(fine):
    """A score of 0 means that there is no snow. It must not lower the score of the snow next to it."""
    share = coarser(np.where(np.isnan(fine), np.nan, fine > 0))
    score = coarser(fine) / np.maximum(share, 0.01)
    return np.where(share >= 0.5, score, np.where(np.isnan(share), np.nan, 0)).astype(np.float32)


COARSER = {'quality': coarser_quality, **dict.fromkeys(('sea_level', 'depth', 'fresh24', 'fresh72'), coarser_sharp)}


def codes_of(values):
    return np.where(np.isnan(values), 0, np.clip(np.rint(np.nan_to_num(values)), 0, 254) + 1).astype(np.uint8)


def water_codes(mm):
    # 0.1 mm steps up to 10 mm/h, 0.5 mm steps above
    return codes_of(np.where(mm <= 10, mm * 10, 100 + (mm - 10) * 2))


def surface_codes(day):
    """Codes of all planes but the temperature, whose base differs from file to file."""
    direction = (np.degrees(np.arctan2(-day['u'], -day['v'])) + 360) % 360
    return np.stack([
        water_codes(day['water']),
        codes_of(day['speed'] * 2),
        codes_of(np.where(np.isnan(direction), np.nan, np.rint(direction / 1.5) % 240)),
        codes_of(day['cloud']),
        water_codes(day['snow']),
        codes_of(day['lightning']),
        codes_of(np.sqrt(np.maximum(day['depth'], 0)) * 10),
        codes_of(day['quality'] * 2),
        codes_of(np.sqrt(np.maximum(day['fresh24'], 0)) * 10),
        codes_of(np.sqrt(np.maximum(day['fresh72'], 0)) * 10),
        codes_of(day['snow_share']),
    ])


def lattice_ground():
    """Real terrain height at every lattice point, from the same tiles as the map's terrain."""
    from PIL import Image

    z = 9
    n = 2 ** z * 256
    lng, lat = lattice()
    px = ((lng[0] + 180) / 360 * n).astype(int)
    py = ((1 - np.arcsinh(np.tan(np.radians(lat[:, 0]))) / np.pi) / 2 * n).astype(int)
    out = np.zeros((ROWS + 1, COLS + 1), np.float32)

    def load(tile):
        tx, ty = tile
        url = f'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{tx}/{ty}.png'
        with urlopen(url, timeout=60) as res:
            rgb = np.asarray(Image.open(res).convert('RGB')).astype(np.float32)
        cols, rows = np.where(px >> 8 == tx)[0], np.where(py >> 8 == ty)[0]
        height = rgb[..., 0] * 256 + rgb[..., 1] + rgb[..., 2] / 256 - 32768
        out[np.ix_(rows, cols)] = height[np.ix_(py[rows] & 255, px[cols] & 255)]

    with ThreadPoolExecutor(16) as pool:
        list(pool.map(load, [(x, y) for x in np.unique(px >> 8) for y in np.unique(py >> 8)]))
    return np.maximum(out, 0)


class CloudAltitudes:
    """Cloud and height of the pressure levels from DWD's ICON-EU (7 km), every 3 hours.

    MeteoSwiss publishes how much low, middle and high cloud there is, but not at which altitude.
    """

    NAME = 'dwd_icon_eu_native'

    def __init__(self):
        self.run, self.end = last_hour(self.NAME, 6, 120)
        places = read(f'data/{self.NAME}/static/coordinates.om', ('lat', 'lon'))
        lat, lng = places['lat'].ravel(), places['lon'].ravel()
        near = (lat > SOUTH - 0.3) & (lat < NORTH + 0.3) & (lng > WEST - 0.3) & (lng < EAST + 0.3)
        self.cells = np.where(near)[0]
        self.lat, self.lng = lat[near], lng[near]
        self.altitude = self.neighbours(1 << (FINEST - CLOUD_ALTITUDE_LEVEL))
        self.cover = self.neighbours(1 << (FINEST - CLOUD_LEVEL))
        self.known = {}

    def neighbours(self, step):
        """The three nearest model cells of each raster point and their weights."""
        lng, lat = lattice(step)
        cells, weights = [], []
        for la, lo in zip(lat.ravel(), lng.ravel()):
            d = (self.lat - la) ** 2 + ((self.lng - lo) * 0.69) ** 2
            best = np.argpartition(d, 3)[:3]
            w = 1 / (d[best] + 1e-5)
            cells.append(best)
            weights.append(w / w.sum())
        return lat.shape, np.array(cells), np.array(weights, np.float32)

    def at_step(self, valid):
        if valid not in self.known:
            names = [f'{kind}_{hpa}hPa' for hpa, _ in PRESSURE_LEVELS
                     for kind in ('relative_humidity', 'geopotential_height')]
            names += ['cloud_cover_low', 'cloud_cover_mid', 'cloud_cover_high']
            run = min(self.run, valid - timedelta(hours=valid.hour % 6))
            raw = read(raw_key(self.NAME, run, valid), names)
            if raw is None:
                raise SystemExit(f'{self.NAME} has no {valid}')

            def on(grid, name):
                shape, cells, weights = grid
                return (raw[name].ravel()[self.cells][cells] * weights).sum(axis=1).reshape(shape)

            levels = []
            for hpa, _ in PRESSURE_LEVELS:
                humidity = np.clip(on(self.altitude, f'relative_humidity_{hpa}hPa') / 100, CLOUD_FROM_HUMIDITY, 1)
                levels.append((1 - np.sqrt((1 - humidity) / (1 - CLOUD_FROM_HUMIDITY))) * 100)
            heights = [on(self.altitude, f'geopotential_height_{hpa}hPa') for hpa, _ in PRESSURE_LEVELS]
            covers = [on(self.cover, f'cloud_cover_{k}') for k in ('low', 'mid', 'high')]
            self.known[valid] = np.stack(levels + heights), np.stack(covers)
        return self.known[valid]

    def at(self, valid):
        """Levels, heights and covers at any hour, between two steps where needed."""
        valid = min(valid, self.end)
        before = valid - timedelta(hours=valid.hour % 3)
        t = (valid - before) / timedelta(hours=3)
        a = self.at_step(before)
        if t == 0:
            return a
        b = self.at_step(before + timedelta(hours=3))
        return tuple(p * (1 - t) + q * t for p, q in zip(a, b))


def packed(codes):
    """Differences between hours are mostly small, which compresses far better."""
    codes = codes.copy()
    codes[:, 1:] = codes[:, 1:] - codes[:, :-1]
    return codes.tobytes()


def save(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'wb') as f:
        f.write(gzip.compress(data, 9, mtime=0))


def write_tile(path, sea_level, codes):
    """Header (temperature of code 1 as int16, 0.1 C), then value x hour x row x column, gzipped."""
    lowest = np.nanmin(sea_level) if np.isfinite(sea_level).any() else 0
    base = int(np.floor(lowest * 10))
    data = np.concatenate([codes_of((sea_level - base / 10) / TEMP_STEP)[None], codes])
    save(path, np.int16(base).astype('<i2').tobytes() + packed(data))


def write_level(folder, level, day):
    t, c = day['sea_level'], surface_codes(day)
    for y in range(0, t.shape[1], TILE):
        for x in range(0, t.shape[2], TILE):
            pad = ((0, 0), (0, max(0, y + TILE - t.shape[1])), (0, max(0, x + TILE - t.shape[2])))
            block = np.pad(t[:, y:y + TILE, x:x + TILE], pad, constant_values=np.nan)
            code = np.pad(c[:, :, y:y + TILE, x:x + TILE], ((0, 0), *pad))
            write_tile(f'{folder}/{level}/{x // TILE}/{y // TILE}.bin', block, code)


def cloud_bytes(ground, covers, levels):
    """Ground height, then low/middle/high cloud, then cloud and height of the pressure levels.

    Rounded to 4 %, 5 % and 30 m, which halves the file and stays far below the forecast's accuracy.
    """
    heights = levels[len(PRESSURE_LEVELS):]
    standard = np.array([m for _, m in PRESSURE_LEVELS], np.float32)[:, None, None, None]
    offsets = np.where(np.isnan(heights), np.nan, (heights - standard) / HEIGHT_STEP + 127)
    return (
        codes_of(ground / 20).tobytes()
        + packed(codes_of(np.rint(covers / 4) * 4))
        + packed(np.concatenate([
            codes_of(np.rint(levels[:len(PRESSURE_LEVELS)] / 5) * 5), codes_of(np.rint(offsets / 3) * 3),
        ]))
    )


def local_hours(date):
    """The hours of a local day and the first one of the next."""
    after = date + timedelta(days=1)
    return [
        datetime(date.year, date.month, date.day, h, tzinfo=LOCAL).astimezone(UTC) for h in range(24)
    ] + [datetime(after.year, after.month, after.day, tzinfo=LOCAL).astimezone(UTC)]


class Forecast:
    def __init__(self):
        self.fine = Model('meteoswiss_icon_ch1', 0.01, (705, 1089), 3, 33)
        self.wide = Model('meteoswiss_icon_ch2', 0.02, (353, 545), 6, 120)
        _, self.fine_end = last_hour(self.fine.name, 3, 33)
        self.ground = lattice_ground()
        self.clouds = CloudAltitudes()
        self.newest = {self.clouds.NAME: self.clouds.run}

    def sources(self, valid):
        """The models behind an hour with their weights and runs."""
        share = min(1, max(0, (self.fine_end - valid) / timedelta(hours=FADE_H)))
        found = [
            (model, weight, newest_run(model, valid))
            for model, weight in ((self.fine, share), (self.wide, 1 - share)) if weight > 0
        ]
        found = [s for s in found if s[2] is not None]
        # Without one of the two forecasts the other one counts in full
        total = sum(weight for _, weight, _ in found)
        return [(model, weight / total, run) for model, weight, run in found]

    def one_hour(self, valid):
        out, used = None, {}
        for model, weight, run in self.sources(valid):
            part = planes_of(model, read(raw_key(model.name, run, valid), VARIABLES), self.ground)
            out = part if weight == 1 else {
                k: p * weight + (out[k] if out else 0) for k, p in part.items()
            }
            used[model.name] = run
        return out and (used, out)

    def past_hour(self, valid):
        run = newest_run(self.wide, valid)
        raw = run and read(raw_key(self.wide.name, run, valid), SNOW_VARIABLES)
        return raw and snow_planes(self.wide, raw, self.ground)

    def write(self, out_dir):
        today = datetime.now(LOCAL).date()
        start = local_hours(today)[0]
        snow = SnowQuality()
        with ThreadPoolExecutor(4) as pool:
            for past in pool.map(self.past_hour, [start - timedelta(hours=h) for h in range(HISTORY_H, 0, -1)]):
                if past:
                    sea_level, water, fresh, depth, _ = past
                    snow.advance(sea_level - LAPSE_C_PER_M * self.ground, water, fresh, depth)
        days = []
        done, quality = None, None
        for d in range(DAYS):
            date = today + timedelta(days=d)
            hours = local_hours(date)
            with ThreadPoolExecutor(4) as pool:
                results = list(pool.map(self.one_hour, hours))
            # Only whole days, so the app never has to join two sources within a day
            if any(r is None for r in results[:24]):
                print(date, 'is not covered completely', flush=True)
                break
            nothing = {k: np.full_like(v, np.nan) for k, v in results[0][1].items()}
            for valid, result in zip(hours, results):
                if result is None:
                    nothing.update({k: np.full_like(quality, np.nan) for k in ('quality', 'fresh24', 'fresh72')})
                    continue
                used, planes = result
                for name, run in used.items():
                    self.newest[name] = max(self.newest.get(name, run), run)
                if done is None or valid > done:
                    ground_temp = planes['sea_level'] - LAPSE_C_PER_M * self.ground
                    quality = snow.advance(ground_temp, planes['water'], planes['snow'], planes['depth'])
                    done = valid
                planes.update(quality=quality, **snow.new)
            hourly = [r[1] if r else nothing for r in results]
            day = {k: np.stack([p[k] for p in hourly]) for k in hourly[0]}
            has_fine = any(r and self.fine.name in r[0] for r in results)
            del results, hourly
            # The 2 km model needs no 1 km files
            finest = FINEST if has_fine else FINEST - 1
            for level in reversed(LEVELS):
                if level < FINEST:
                    day = {k: COARSER.get(k, coarser)(v) for k, v in day.items()}
                if level <= finest:
                    write_level(f'{out_dir}/{date}', level, day)
                if level == CLOUD_LEVEL:
                    self.write_clouds(f'{out_dir}/{date}/clouds.bin', hours, day)
            days.append({'date': str(date), 'finest': finest})
            print(date, 'finest level', finest, flush=True)
        if len(days) < 2:
            raise SystemExit('Too little forecast data')
        with open(f'{out_dir}/index.json', 'w') as f:
            json.dump({
                'v': VERSION,
                'createdAt': datetime.now(UTC).isoformat(timespec='seconds'),
                'runs': {name: run.isoformat() for name, run in self.newest.items()},
                'days': days,
            }, f)

    def write_clouds(self, path, hours, day):
        with ThreadPoolExecutor(6) as pool:
            steps = list(pool.map(self.clouds.at, hours))
        covers = np.stack([day[k] for k in ('low', 'mid', 'high')])
        around = np.stack([c for _, c in steps], axis=1)
        covers = np.where(np.isnan(covers), around, covers)
        ground = self.ground
        for _ in range(FINEST - CLOUD_LEVEL):
            ground = coarser(ground)
        save(path, cloud_bytes(ground, covers, np.stack([s for s, _ in steps], axis=1)))

    def write_check(self, out_dir, path, day_index=1):
        """Raw values around some places, and the files with which the app draws these places."""
        with open(f'{out_dir}/index.json') as f:
            index = json.load(f)
        day = index['days'][day_index]
        date = datetime.fromisoformat(day['date']).date()
        hours = local_hours(date)
        start = local_hours(datetime.fromisoformat(index['days'][0]['date']).date())[0]
        files = {f'{date}/clouds.bin': clouds_near_places(f'{out_dir}/{date}/clouds.bin')}
        places = []
        for name, lat, lng in PLACES:
            for level in range(LEVELS[0], day['finest'] + 1):
                points = 1 << (level - 2)
                x, y = (lng - WEST) / (EAST - WEST) * 32 * points, (lat - SOUTH) / (NORTH - SOUTH) * 20 * points
                for tx in {int(x + d) // TILE for d in (-CHECK_POINTS, CHECK_POINTS)}:
                    for ty in {int(y + d) // TILE for d in (-CHECK_POINTS, CHECK_POINTS)}:
                        key = f'{date}/{level}/{tx}/{ty}.bin'
                        if os.path.exists(f'{out_dir}/{key}'):
                            files[key] = tile_near_places(f'{out_dir}/{key}', level, tx, ty)
            checks = []
            for h in CHECK_HOURS:
                sources = self.sources(hours[h])
                cells = [c for model, _, run in sources for c in raw_cells(model, run, hours[h], lat, lng, 9)]
                step = 1 << (FINEST - CLOUD_LEVEL)
                at_lng = WEST + round(COLS * (lng - WEST) / (EAST - WEST) / step) * step * (EAST - WEST) / COLS
                at_lat = SOUTH + round(ROWS * (lat - SOUTH) / (NORTH - SOUTH) / step) * step * (NORTH - SOUTH) / ROWS
                checks.append({
                    'hour': h, 'cells': cells,
                    # `coarser` runs twice for the cloud raster, which reaches 3 lattice points to each side
                    'clouds': raw_clouds(sources, hours[h], at_lat, at_lng, step - 1),
                    # The raster points on all sides of the place, with what counts for them
                    'cloudsWide': raw_clouds(sources, hours[h], lat, lng, 2 * step),
                })
            history = []
            moment = start - timedelta(hours=HISTORY_H)
            while moment <= hours[12]:
                # The same models as in `write`, the one that counts most comes first
                run = newest_run(self.wide, moment)
                past = [(self.wide, 1, run)] if run else []
                sources = past if moment < start else sorted(self.sources(moment), key=lambda s: -s[1])
                cells = [c for model, _, run in sources for c in raw_cells(model, run, moment, lat, lng, 4)]
                if cells:
                    history.append([[c['temp'], c['height'], c['water'], c['snowLimit'], c['depth']] for c in cells])
                moment += timedelta(hours=1)
            places.append({'name': name, 'lat': lat, 'lng': lng, 'checks': checks, 'history': history})
        with open(path, 'w') as f:
            json.dump({
                'index': index, 'date': str(date), 'places': places, 'bulletins': fetch_bulletins(), 'files': files,
            }, f)
            f.write('\n')


def fetch_bulletins():
    """Untouched avalanche bulletins of the regions around the places, by region group."""
    today = datetime.now(UTC).date()
    out = {}
    for region, group in REGIONS.items():
        for date in (today, today - timedelta(days=1)):
            url = f'https://static.avalanche.report/eaws_bulletins/{date}/{date}-{group}.json'
            try:
                with urlopen(url, timeout=30) as res:
                    bulletins = json.load(res)['bulletins']
            except (OSError, ValueError, KeyError) as err:
                print(f'::warning::No avalanche bulletin of {group} for {date}: {err}', flush=True)
                continue
            found = [b for b in bulletins if region in [r.get('regionID') for r in b.get('regions', [])]]
            if found:
                out.setdefault(group, []).extend(b for b in found if b not in out.get(group, []))
                break
    return out


def near_places(level, first_col, first_row, cols, rows):
    """Which points of a raster lie next to one of the places."""
    step = 1 << (FINEST - level)
    col, row = np.meshgrid(first_col + np.arange(cols), first_row + np.arange(rows))
    keep = np.zeros(col.shape, bool)
    for _, lat, lng in PLACES:
        x = (lng - WEST) / (EAST - WEST) * COLS / step
        y = (lat - SOUTH) / (NORTH - SOUTH) * ROWS / step
        keep |= (abs(col - x) <= CHECK_POINTS) & (abs(row - y) <= CHECK_POINTS)
    return keep


def trimmed(data):
    return base64.b64encode(gzip.compress(data.tobytes(), 9, mtime=0)).decode()


def unpacked(path):
    with open(path, 'rb') as f:
        return np.frombuffer(gzip.decompress(f.read()), np.uint8).copy()


def tile_near_places(path, level, x, y):
    """A tile with "no value" far from the places, which keeps the check small."""
    data = unpacked(path)
    # The coarsest level is the overview that the app always holds in full
    keep = near_places(level, x * TILE, y * TILE, TILE, TILE) | (level == LEVELS[0])
    data[2:].reshape(-1, TILE, TILE)[:, ~keep] = 0
    return trimmed(data)


def clouds_near_places(path):
    data = unpacked(path)
    offset = 0
    for planes, level in ((1, CLOUD_LEVEL), (3 * STEPS, CLOUD_LEVEL), (14 * STEPS, CLOUD_ALTITUDE_LEVEL)):
        step = 1 << (FINEST - level)
        cols, rows = COLS // step + 1, ROWS // step + 1
        size = planes * cols * rows
        data[offset:offset + size].reshape(planes, rows, cols)[:, ~near_places(level, 0, 0, cols, rows)] = 0
        offset += size
    return trimmed(data)


def locate_cells(model):
    """Geographic coordinates of the model cells."""
    if not hasattr(model, 'places'):
        # From the rotated grid back to geographic coordinates
        y = np.radians(-4.06 + model.step * np.arange(model.shape[0]))[:, None]
        x = np.radians(-6.46 + model.step * np.arange(model.shape[1]))[None, :]
        s, c = np.sin(np.radians(47)), np.cos(np.radians(47))
        la = np.arcsin(np.sin(y) * c + np.cos(y) * np.cos(x) * s)
        lo = np.arctan2(np.cos(y) * np.sin(x), np.cos(y) * np.cos(x) * c - np.sin(y) * s)
        model.places = np.degrees(la), np.degrees(lo) + 10
        model.raw_height = read(f'data/{model.name}/static/HSURF.om')
    return model.places


def raw_clouds(sources, valid, lat, lng, reach):
    """Least, mean and most low, middle and high cloud (%) of all model cells up to `reach` lattice points away.

    The clouds of the app are averages, so a single cloudy cell can show in them. None may be left out here.
    """
    parts = []
    for model, weight, run in sources:
        # A lattice point lies between the cells next to it. The model's grid is slightly turned.
        cell = model.step * 1.1
        la, lo = locate_cells(model)
        near = (abs(la - lat) <= reach * (NORTH - SOUTH) / ROWS + cell) & (
            abs(lo - lng) <= reach * (EAST - WEST) / COLS + cell / np.cos(np.radians(lat))
        )
        raw = read(raw_key(model.name, run, valid), VARIABLES)
        covers = [raw[f'cloud_cover_{kind}'][near] for kind in ('low', 'mid', 'high')]
        parts.append([(float(c.min()), float(c.mean()) * weight, float(c.max())) for c in covers])
    return [
        [round(v, 1) for v in (min(p[0] for p in kind), sum(p[1] for p in kind), max(p[2] for p in kind))]
        for kind in zip(*parts)
    ]


def raw_cells(model, run, valid, lat, lng, count):
    """Untouched values of the model cells next to a place, found by plain distance."""
    places = locate_cells(model)
    d = (places[0] - lat) ** 2 + ((places[1] - lng) * np.cos(np.radians(lat))) ** 2
    nearest = np.argsort(d, axis=None)[:count]
    raw = read(raw_key(model.name, run, valid), VARIABLES)

    def value(name, cell):
        v = float(raw[name].ravel()[cell])
        return None if np.isnan(v) else round(v, 3)

    out = []
    for cell in nearest:
        height = float(model.raw_height.ravel()[cell])
        out.append({
            'height': round(height) if height > -500 else None,
            'temp': value('temperature_2m', cell),
            'water': value('precipitation', cell),
            'u': value('wind_u_component_10m', cell),
            'v': value('wind_v_component_10m', cell),
            'cloud': value('cloud_cover', cell),
            'low': value('cloud_cover_low', cell),
            'mid': value('cloud_cover_mid', cell),
            'high': value('cloud_cover_high', cell),
            'cape': value('cape', cell),
            'snowLimit': value('snowfall_height', cell),
            'depth': value('snow_depth', cell),
        })
    return out


if __name__ == '__main__':
    forecast = Forecast()
    forecast.write(sys.argv[1])
    if len(sys.argv) > 2:
        forecast.write_check(sys.argv[1], sys.argv[2])
