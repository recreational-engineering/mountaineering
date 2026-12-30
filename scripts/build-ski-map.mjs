/**
 * Builds the bundled vector tiles in public/ski/ (pistes, lifts and peaks) from OpenStreetMap.
 *
 * Input is a folder with two files, made with osmium-tool from any OSM extract that covers the Alps:
 *   osmium tags-filter alps.osm.pbf w/piste:type r/piste:type w/aerialway w/railway=funicular \
 *     n/natural=peak,volcano -o ski.osm.pbf
 *   osmium export ski.osm.pbf -u type_id -f geojsonseq -x print_record_separator=false -o ski.geojsonseq
 *   osmium tags-filter ski.osm.pbf -R r/route=piste,ski -f opl -o routes.opl
 *
 * Usage: node scripts/build-ski-map.mjs <folder>
 */
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { GeoJSONVT } from '@maplibre/geojson-vt';
import { fromGeojsonVt } from '@maplibre/vt-pbf';
import { PNG } from 'pngjs';

const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '../public/ski');
const BBOX = [4.5, 43.5, 17.5, 48.5];
const MIN_ZOOM = 8;
const MAX_ZOOM = 11;
const EXTENT = 8192;
const DEM_ZOOM = 11;
const DEM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
/**
 * A peak that rises less than MIN_RISE_M above the lowest ground within 2.5 km is a knoll in the
 * valley. So is one a little higher that hardly stands out from the ground around it.
 */
const MIN_RISE_M = 300;
const LOW_RISE_M = 600;
const MIN_ABOVE_MEDIAN_M = 150;
/** The same goes for a low hill near the foot of much higher mountains, such as Lanser Kopf. */
const MOUNTAINS_RADIUS_M = 7000;
const MIN_SHARE_OF_RELIEF = 0.3;
const RISE_RADIUS_M = 2500;

const LIFT_KINDS = {
  gondola: 'gondola',
  cable_car: 'gondola',
  mixed_lift: 'gondola',
  funicular: 'gondola',
  chair_lift: 'chair',
  drag_lift: 'drag',
  't-bar': 'drag',
  'j-bar': 'drag',
  platter: 'drag',
  rope_tow: 'drag',
  magic_carpet: 'drag',
};
/** Link runs between pistes ("connection") are drawn as downhill. */
const PISTE_KINDS = ['downhill', 'connection', 'nordic', 'skitour', 'sled'];

const round = (n) => Math.round(n * 1e6) / 1e6;
const roundCoords = (c) => (typeof c[0] === 'number' ? [round(c[0]), round(c[1])] : c.map(roundCoords));

function firstPoint(coords) {
  let c = coords;
  while (typeof c[0] !== 'number') c = c[0];
  return c;
}

const inAlps = ([lng, lat]) => lng >= BBOX[0] && lng <= BBOX[2] && lat >= BBOX[1] && lat <= BBOX[3];

const mercX = (lng, z) => ((lng + 180) / 360) * 2 ** z;
const mercY = (lat, z) => {
  const r = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z;
};

/** Names and numbers that mappers put on the route relation instead of on its ways. */
async function readRouteTags(path) {
  const byWay = new Map();
  const unescape = (s) => s.replace(/%([0-9a-f]+)%/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
  for (const line of (await readFile(path, 'utf8')).split('\n')) {
    if (!line.startsWith('r')) continue;
    const fields = line.split(' ');
    const tagField = fields.find((f) => f.startsWith('T'));
    const members = fields.find((f) => f.startsWith('M'));
    if (!tagField || !members) continue;
    const tags = Object.fromEntries(
      tagField
        .slice(1)
        .split(',')
        .map((kv) => kv.split('=').map(unescape))
    );
    for (const m of members.slice(1).split(',')) {
      if (m.startsWith('w') && !byWay.has(m.split('@')[0])) byWay.set(m.split('@')[0], tags);
    }
  }
  return byWay;
}

function pisteFeature(feature, id, route) {
  const own = feature.properties;
  const p = { ...route, ...own };
  if (!p['piste:type'] || p['piste:abandoned'] === 'yes' || p['abandoned'] === 'yes') return null;
  const type = PISTE_KINDS.find((k) => p['piste:type'].split(';').includes(k));
  if (!type) return null;
  const kind = type === 'connection' ? 'downhill' : type;
  const isPolygon = feature.geometry.type.endsWith('Polygon');
  const fromRelation = id.startsWith('a') && Number(id.slice(1)) % 2 === 1;
  // osmium exports a closed way both as a line and as an area. Downhill ones are areas, loops are not.
  const isArea = fromRelation || own.area === 'yes' || (kind === 'downhill' && own.area !== 'no');
  if (isPolygon && !isArea) return null;
  if (!isPolygon) {
    const c = feature.geometry.coordinates;
    const closed = c.length > 3 && c[0][0] === c.at(-1)[0] && c[0][1] === c.at(-1)[1];
    if (closed && isArea) return null;
  }
  const props = { kind };
  if (p['piste:difficulty']) props.diff = p['piste:difficulty'].split(';')[0];
  if (!isPolygon) {
    const name = own['piste:name'] ?? own.name ?? route?.['piste:name'] ?? route?.name;
    const ref = own['piste:ref'] ?? own.ref ?? route?.['piste:ref'] ?? route?.ref;
    if (ref && name && !name.includes(ref)) props.label = `${ref} ${name}`;
    else if (name || ref) props.label = name ?? ref;
  }
  return {
    layer: isPolygon ? 'piste_area' : 'piste',
    feature: {
      type: 'Feature',
      properties: props,
      geometry: { type: feature.geometry.type, coordinates: roundCoords(feature.geometry.coordinates) },
    },
  };
}

const demCache = new Map();
function demTile(x, y) {
  const key = `${x}/${y}`;
  if (!demCache.has(key)) {
    demCache.set(
      key,
      (async () => {
        for (let attempt = 0; ; attempt++) {
          try {
            const res = await fetch(`${DEM_URL}/${DEM_ZOOM}/${key}.png`);
            if (!res.ok) throw new Error(`DEM ${key}: HTTP ${res.status}`);
            const { data } = PNG.sync.read(Buffer.from(await res.arrayBuffer()));
            const out = new Float32Array(256 * 256);
            for (let i = 0; i < out.length; i++) {
              out[i] = data[i * 4] * 256 + data[i * 4 + 1] + data[i * 4 + 2] / 256 - 32768;
            }
            return out;
          } catch (err) {
            if (attempt >= 4) throw err;
            await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
          }
        }
      })()
    );
  }
  return demCache.get(key);
}

/** Height of the peak in the terrain data, and the lowest and median ground around it, in metres. */
async function surroundings(lng, lat) {
  const px = mercX(lng, DEM_ZOOM) * 256;
  const py = mercY(lat, DEM_ZOOM) * 256;
  const mpp = (40075016.7 * Math.cos((lat * Math.PI) / 180)) / 2 ** DEM_ZOOM / 256;
  const r = RISE_RADIUS_M / mpp;
  let lowest = Infinity;
  let top = -Infinity;
  const heights = [];
  for (let ty = Math.floor((py - r) / 256); ty <= Math.floor((py + r) / 256); ty++) {
    for (let tx = Math.floor((px - r) / 256); tx <= Math.floor((px + r) / 256); tx++) {
      const dem = await demTile(tx, ty);
      for (let y = Math.max(0, Math.ceil(py - r - ty * 256)); y < Math.min(256, py + r - ty * 256); y++) {
        for (let x = Math.max(0, Math.ceil(px - r - tx * 256)); x < Math.min(256, px + r - tx * 256); x++) {
          const d = Math.hypot(tx * 256 + x - px, ty * 256 + y - py);
          if (d > r) continue;
          const h = dem[y * 256 + x];
          if ((x + y) % 2 === 0) heights.push(h);
          if (h < lowest) lowest = h;
          if (d < 3 && h > top) top = h;
        }
      }
    }
  }
  heights.sort((a, b) => a - b);
  let highest = top;
  const far = MOUNTAINS_RADIUS_M / mpp;
  for (let y = py - far; y <= py + far; y += 6) {
    for (let x = px - far; x <= px + far; x += 6) {
      if (Math.hypot(x - px, y - py) > far) continue;
      const dem = await demTile(Math.floor(x / 256), Math.floor(y / 256));
      highest = Math.max(highest, dem[(Math.floor(y) & 255) * 256 + (Math.floor(x) & 255)]);
    }
  }
  return { highest, top, lowest, median: heights[heights.length >> 1] };
}

async function main() {
  const dir = process.argv[2];
  if (!dir) throw new Error('Usage: node scripts/build-ski-map.mjs <folder with ski.geojsonseq and routes.opl>');
  const routes = await readRouteTags(join(dir, 'routes.opl'));
  const layers = { piste_area: [], piste: [], lift: [], station: [], peak: [] };
  const peaks = [];

  for await (const line of createInterface({ input: createReadStream(join(dir, 'ski.geojsonseq')) })) {
    if (!line) continue;
    const f = JSON.parse(line);
    if (!f.geometry || !inAlps(firstPoint(f.geometry.coordinates))) continue;
    const id = String(f.id);
    const p = f.properties;
    if (f.geometry.type === 'Point') {
      if (p.name && (p.natural === 'peak' || p.natural === 'volcano')) peaks.push(f);
      continue;
    }
    const lift = LIFT_KINDS[p.aerialway] ?? (p.railway === 'funicular' ? 'gondola' : null);
    if (lift) {
      if (f.geometry.type !== 'LineString' || p.access === 'no' || p.abandoned === 'yes' || p.disused === 'yes') continue;
      const coordinates = roundCoords(f.geometry.coordinates);
      const properties = { kind: lift };
      if (p.name ?? p.ref) properties.label = p.name ?? p.ref;
      layers.lift.push({ type: 'Feature', properties, geometry: { type: 'LineString', coordinates } });
      for (const end of [coordinates[0], coordinates.at(-1)]) {
        layers.station.push({ type: 'Feature', properties: { kind: lift }, geometry: { type: 'Point', coordinates: end } });
      }
      continue;
    }
    const piste = pisteFeature(f, id, routes.get(id));
    if (piste) layers[piste.layer].push(piste.feature);
  }

  let valley = 0;
  const queue = [...peaks];
  await Promise.all(
    Array.from({ length: 24 }, async () => {
      for (let f = queue.pop(); f; f = queue.pop()) {
        const [lng, lat] = f.geometry.coordinates;
        const tagged = parseFloat(String(f.properties.ele ?? '').replace(',', '.'));
        const ground = await surroundings(lng, lat);
        // A height tag far off the terrain is a typing error
        const usable = Number.isFinite(tagged) && Math.abs(tagged - ground.top) < 250;
        const ele = usable ? tagged : ground.top;
        const rise = ele - ground.lowest;
        const lowHill =
          rise < LOW_RISE_M &&
          (ele - ground.median < MIN_ABOVE_MEDIAN_M ||
            rise < MIN_SHARE_OF_RELIEF * (ground.highest - ground.lowest));
        if (rise < MIN_RISE_M || lowHill) {
          valley++;
          continue;
        }
        const properties = { name: f.properties.name.replace(/^[`´]/, '’'), rise: Math.round(rise) };
        if (usable) properties.ele = Math.round(ele);
        layers.peak.push({ type: 'Feature', properties, geometry: { type: 'Point', coordinates: [round(lng), round(lat)] } });
      }
    })
  );
  layers.peak.sort((a, b) => b.properties.rise - a.properties.rise || a.properties.name.localeCompare(b.properties.name));

  const indexes = Object.fromEntries(
    Object.entries(layers).map(([name, features]) => [
      name,
      new GeoJSONVT(
        { type: 'FeatureCollection', features },
        { maxZoom: MAX_ZOOM, indexMaxZoom: 6, extent: EXTENT, buffer: 128, tolerance: 6 }
      ),
    ])
  );

  await rm(OUT, { recursive: true, force: true });
  const available = {};
  let count = 0;
  let bytes = 0;
  for (let z = MIN_ZOOM; z <= MAX_ZOOM; z++) {
    available[z] = [];
    for (let x = Math.floor(mercX(BBOX[0], z)); x <= Math.floor(mercX(BBOX[2], z)); x++) {
      const column = [];
      for (let y = Math.floor(mercY(BBOX[3], z)); y <= Math.floor(mercY(BBOX[1], z)); y++) {
        const tile = {};
        for (const [name, index] of Object.entries(indexes)) {
          if (name === 'station' && z < 11) continue;
          if (name === 'peak' && z < 10) continue;
          const t = index.getTile(z, x, y);
          if (!t?.features.length) continue;
          tile[name] = t;
        }
        if (Object.keys(tile).length === 0) continue;
        const data = gzipSync(fromGeojsonVt(tile, { version: 2, extent: EXTENT }), { level: 9 });
        await mkdir(join(OUT, `${z}/${x}`), { recursive: true });
        await writeFile(join(OUT, `${z}/${x}/${y}.bin`), data);
        column.push(y);
        count++;
        bytes += data.length;
      }
      if (column.length) available[z].push([x, column]);
    }
  }
  await writeFile(
    resolve(OUT, '../../src/data/ski-tiles-index.json'),
    `${JSON.stringify(Object.fromEntries(Object.entries(available).map(([z, cols]) => [z, Object.fromEntries(cols)])))}\n`
  );
  const n = Object.fromEntries(Object.entries(layers).map(([k, v]) => [k, v.length]));
  console.log({ ...n, valleyPeaksLeftOut: valley, tiles: count, megabytes: +(bytes / 1e6).toFixed(1) });
}

await main();
