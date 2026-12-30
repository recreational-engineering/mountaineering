"""Records the terrain around the places that src/__tests__/overlay-zoom.test.ts looks at.

Run `python scripts/record-terrain-fixture.py` only to refresh the recording; the tests themselves
never use the network. It needs the packages of requirements-forecast.txt.
"""
import base64
import gzip
import io
import json
import math
import urllib.request

import numpy as np
from PIL import Image

TILES = 'https://tiles.mapterhorn.com/{}/{}/{}.webp'
SIZE = 512
PLACES = [
    ('Zugspitze', 47.4211, 10.9854),
    ('Innsbruck', 47.2692, 11.4041),
    ('Aachensee', 47.4567, 11.7072),
    ('Kitzsteinhorn', 47.1881, 12.6875),
    ('Matterhorn', 45.9766, 7.6585),
]
# Terrain zoom -> width in pixels of the recorded square
CROPS = {7: 32, 8: 32, 9: 48, 10: 64, 11: 64, 12: 128, 13: 192}
STEP_M = 0.2
tiles = {}


def tile(z, x, y):
    if (z, x, y) not in tiles:
        request = urllib.request.Request(TILES.format(z, x, y), headers={'User-Agent': 'Mozilla/5.0'})
        with urllib.request.urlopen(request, timeout=60) as res:
            rgb = np.asarray(Image.open(io.BytesIO(res.read())).convert('RGB')).astype(float)
        tiles[z, x, y] = rgb[..., 0] * 256 + rgb[..., 1] + rgb[..., 2] / 256 - 32768
    return tiles[z, x, y]


out = []
for name, lat, lng in PLACES:
    crops = []
    for z, width in CROPS.items():
        world = SIZE * 2 ** z
        rad = math.radians(lat)
        gx = int((lng + 180) / 360 * world) - width // 2
        gy = int((1 - math.log(math.tan(rad) + 1 / math.cos(rad)) / math.pi) / 2 * world) - width // 2
        heights = np.array([
            [tile(z, x // SIZE, y // SIZE)[y % SIZE, x % SIZE] for x in range(gx, gx + width)]
            for y in range(gy, gy + width)
        ])
        codes = np.round(heights / STEP_M).astype(int)
        # Differences to the pixel on the left compress well
        steps = np.diff(codes, axis=1, prepend=0).astype('<i2')
        packed = base64.b64encode(gzip.compress(steps.tobytes(), 9, mtime=0)).decode()
        crops.append({'z': z, 'gx': gx, 'gy': gy, 'size': width, 'steps': packed})
    out.append({'name': name, 'lat': lat, 'lng': lng, 'dem': crops})
with open('src/__tests__/fixtures/terrain.json', 'w') as f:
    json.dump({'stepM': STEP_M, 'places': out}, f)
    f.write('\n')
