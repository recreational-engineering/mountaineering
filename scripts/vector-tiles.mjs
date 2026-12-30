/** Shared by the scripts that bundle OpenStreetMap data as vector tiles under public/. */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { GeoJSONVT } from '@maplibre/geojson-vt';
import { fromGeojsonVt } from '@maplibre/vt-pbf';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const BBOX = [4.5, 43.5, 17.5, 48.5];
export const MIN_ZOOM = 8;
export const MAX_ZOOM = 11;

export const inAlps = ([lng, lat]) =>
  lng >= BBOX[0] && lng <= BBOX[2] && lat >= BBOX[1] && lat <= BBOX[3];
export const mercX = (lng, z) => ((lng + 180) / 360) * 2 ** z;
export const mercY = (lat, z) => {
  const r = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z;
};

/** Tags of one line of osmium's OPL text format. */
export function oplTags(line) {
  const field = line.split(' ').find((f) => f.startsWith('T'));
  if (!field || field === 'T') return {};
  const unescape = (s) => s.replace(/%([0-9a-f]+)%/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
  return Object.fromEntries(
    field
      .slice(1)
      .split(',')
      .map((kv) => kv.split('=').map(unescape))
  );
}

/**
 * Writes public/<name>/{z}/{x}/{y}.bin and the list of existing tiles, src/data/<name>-tiles-index.json.
 * `layers` maps a layer name to { features, minZoom }.
 */
export async function writeTiles(name, layers, extent) {
  const out = join(ROOT, 'public', name);
  const indexes = Object.entries(layers).map(([layer, { features, minZoom = MIN_ZOOM }]) => ({
    layer,
    minZoom,
    index: new GeoJSONVT(
      { type: 'FeatureCollection', features },
      { maxZoom: MAX_ZOOM, indexMaxZoom: 6, extent, buffer: extent / 64, tolerance: (extent * 6) / 8192 }
    ),
  }));
  await rm(out, { recursive: true, force: true });
  const available = {};
  let tiles = 0;
  let bytes = 0;
  for (let z = MIN_ZOOM; z <= MAX_ZOOM; z++) {
    available[z] = {};
    for (let x = Math.floor(mercX(BBOX[0], z)); x <= Math.floor(mercX(BBOX[2], z)); x++) {
      for (let y = Math.floor(mercY(BBOX[3], z)); y <= Math.floor(mercY(BBOX[1], z)); y++) {
        const tile = {};
        for (const { layer, minZoom, index } of indexes) {
          const t = z >= minZoom ? index.getTile(z, x, y) : null;
          if (t?.features.length) tile[layer] = t;
        }
        if (Object.keys(tile).length === 0) continue;
        const data = gzipSync(fromGeojsonVt(tile, { version: 2, extent }), { level: 9 });
        await mkdir(join(out, `${z}/${x}`), { recursive: true });
        await writeFile(join(out, `${z}/${x}/${y}.bin`), data);
        (available[z][x] ??= []).push(y);
        tiles++;
        bytes += data.length;
      }
    }
  }
  await writeFile(join(ROOT, `src/data/${name}-tiles-index.json`), `${JSON.stringify(available)}\n`);
  return { tiles, megabytes: +(bytes / 1e6).toFixed(1) };
}
