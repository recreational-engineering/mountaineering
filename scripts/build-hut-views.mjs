/**
 * Rates the view and the free position of the serviced huts of the Alps from the terrain, and finds the
 * next lake and the easiest way up: public/places/hut-views.json, for the suggestions of similar huts.
 *
 * Usage: node scripts/build-hut-views.mjs <folder that keeps the terrain tiles>
 * It reads public/trails, public/ski, public/drive and public/places/huts.json, so run it after those changed.
 */
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { PNG } from 'pngjs';
import { createServer } from 'vite';

const DEM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
const MIN_ELEVATION_M = 1300;
/** Fine terrain around the hut, coarse terrain for the far view. */
const NEAR_ZOOM = 12;
const FAR_ZOOM = 10;
const NEAR_M = 1500;
const FAR_M = 50_000;
const EYE_M = 4;
const AZIMUTHS = 72;
/** Earth radius that allows for the bending of light. */
const VIEW_RADIUS_M = 6_371_000 / 0.87;
const SAME_HUT_M = 200;
/** The route planner's default home. */
const MUNICH = { name: 'Munich', lng: 11.5755, lat: 48.1374 };
const SUMMER_DAY = '2026-08-15';

const cache = process.argv[2];
if (!cache) throw new Error('Usage: node scripts/build-hut-views.mjs <folder for terrain tiles>');
await mkdir(cache, { recursive: true });

const bytesOf = async (path) => (existsSync(path) ? new Uint8Array(await readFile(path)).buffer : null);
const metersBetween = (a, b) =>
  Math.hypot((a.lng - b.lng) * 111_320 * Math.cos((a.lat * Math.PI) / 180), (a.lat - b.lat) * 111_320);
const round = (n, digits = 0) => Math.round(n * 10 ** digits) / 10 ** digits;

// ---- Huts, lakes and lifts that the app already has ----

const vite = await createServer({ server: { middlewareMode: true, ws: false }, appType: 'custom', logLevel: 'error' });
const { GOAL_KINDS, PackedReader, TrailNetwork } = await vite.ssrLoadModule('/src/tour/trail-network.ts');
const { DriveTimes } = await vite.ssrLoadModule('/src/tour/drive-time.ts');

async function readGoals() {
  const r = await PackedReader.open(await bytesOf('public/trails/goals.bin'));
  const [count, regionCount, altCount] = r.uints(3);
  const x = r.sums(count);
  const y = r.sums(count);
  const ele = r.uints(count);
  const kind = r.uints(count);
  r.uints(count);
  const region = r.uints(count);
  r.uints(altCount);
  const text = r.lines();
  const grid = 2 ** 23;
  return Array.from({ length: count }, (_, i) => ({
    name: text[regionCount + i],
    kind: GOAL_KINDS[kind[i] & 7],
    lng: round(((x[i] + 0.5) / grid) * 360 - 180, 5),
    lat: round((Math.atan(Math.sinh(Math.PI * (1 - (2 * (y[i] + 0.5)) / grid))) * 180) / Math.PI, 5),
    ele: ele[i],
    region: text[region[i]],
  }));
}

const goals = await readGoals();
const mapHuts = JSON.parse(await readFile('public/places/huts.json', 'utf8'));
const huts = [];
for (const goal of goals.filter((g) => g.kind === 'hut')) {
  const twin = mapHuts.find((h) => Math.abs(h.lat - goal.lat) < 0.003 && metersBetween(h, goal) < SAME_HUT_M);
  if (twin) twin.used = true;
  huts.push({ ...goal, beds: twin?.beds, website: twin?.website });
}
for (const h of mapHuts) {
  if (h.kind === 'hut' && !h.used) huts.push({ ...h, ele: h.ele ?? 0, region: '' });
}
const lakes = goals.filter((g) => g.kind === 'lake');

async function readLiftStations() {
  const stations = [];
  const root = 'public/ski/11';
  for (const x of await readdir(root)) {
    for (const file of await readdir(join(root, x))) {
      const tile = new VectorTile(new PbfReader(gunzipSync(await readFile(join(root, x, file)))));
      const lifts = tile.layers.lift;
      for (let i = 0; i < (lifts?.length ?? 0); i++) {
        const { properties, geometry } = lifts.feature(i).toGeoJSON(Number(x), parseInt(file, 10), 11);
        if (properties.kind !== 'gondola' && properties.kind !== 'chair') continue;
        const lines = geometry.type === 'LineString' ? [geometry.coordinates] : geometry.coordinates;
        for (const line of lines) for (const [lng, lat] of [line[0], line.at(-1)]) stations.push({ lng, lat });
      }
    }
  }
  return stations;
}
const stations = await readLiftStations();
if (stations.length === 0) throw new Error('No lift stations in public/ski');

// ---- Terrain ----

function pixelOf({ lng, lat }, zoom) {
  const size = 256 * 2 ** zoom;
  return [
    ((lng + 180) / 360) * size,
    ((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * size,
  ];
}

const tiles = new Map();
async function loadTile(key) {
  const path = join(cache, `${key.replaceAll('/', '_')}.png`);
  for (let attempt = 1; !existsSync(path); attempt++) {
    const res = await fetch(`${DEM_URL}/${key}.png`).catch(() => null);
    if (res?.ok) await writeFile(path, Buffer.from(await res.arrayBuffer()));
    else if (attempt === 4) throw new Error(`Terrain ${key}: HTTP ${res?.status}`);
  }
  const { data } = PNG.sync.read(await readFile(path));
  const heights = new Float32Array(256 * 256);
  for (let i = 0; i < heights.length; i++) {
    heights[i] = data[i * 4] * 256 + data[i * 4 + 1] + data[i * 4 + 2] / 256 - 32768;
  }
  tiles.set(key, heights);
}

const pixelAt = (x, y, zoom) =>
  tiles.get(`${zoom}/${x >> 8}/${y >> 8}`)?.[(y & 255) * 256 + (x & 255)] ?? NaN;

/** Between the four pixels around a point, NaN where no tile is loaded. */
function heightAt(px, py, zoom) {
  const x = Math.floor(px - 0.5);
  const y = Math.floor(py - 0.5);
  const fx = px - 0.5 - x;
  const fy = py - 0.5 - y;
  return (
    (pixelAt(x, y, zoom) * (1 - fx) + pixelAt(x + 1, y, zoom) * fx) * (1 - fy) +
    (pixelAt(x, y + 1, zoom) * (1 - fx) + pixelAt(x + 1, y + 1, zoom) * fx) * fy
  );
}

const mountainHuts = huts.filter((h) => !h.ele || h.ele >= MIN_ELEVATION_M);
const wanted = new Set();
function want(place, zoom, radiusM) {
  const [px, py] = pixelOf(place, zoom);
  const r = radiusM / ((156_543 * Math.cos((place.lat * Math.PI) / 180)) / 2 ** zoom);
  for (let x = Math.floor(px - r - 1) >> 8; x <= Math.floor(px + r + 1) >> 8; x++) {
    for (let y = Math.floor(py - r - 1) >> 8; y <= Math.floor(py + r + 1) >> 8; y++) wanted.add(`${zoom}/${x}/${y}`);
  }
}
for (const hut of mountainHuts) {
  want(hut, NEAR_ZOOM, NEAR_M);
  want(hut, FAR_ZOOM, FAR_M);
}
const queue = [...wanted];
await Promise.all(
  Array.from({ length: 24 }, async () => {
    for (let key = queue.pop(); key; key = queue.pop()) await loadTile(key);
  })
);

const DISTANCES = [];
for (let r = 30; r < 300; r += 30) DISTANCES.push(r);
for (let r = 300; r < NEAR_M; r += 60) DISTANCES.push(r);
for (let r = NEAR_M; r < FAR_M; r *= 1.03) DISTANCES.push(r);

/** What can be seen from the hut, and how it stands above the ground around it. */
function lookAround(hut) {
  const [nearX, nearY] = pixelOf(hut, NEAR_ZOOM);
  const [farX, farY] = pixelOf(hut, FAR_ZOOM);
  const perPixel = (zoom) => (156_543 * Math.cos((hut.lat * Math.PI) / 180)) / 2 ** zoom;
  const ground = heightAt(nearX, nearY, NEAR_ZOOM);
  const eye = ground + EYE_M;
  let horizon = 0;
  let farthest = 0;
  let area = 0;
  let depth = 0;
  let lowest = ground;
  const ring = { 1000: [0, 0], 3000: [0, 0] };
  for (let a = 0; a < AZIMUTHS; a++) {
    const sin = Math.sin((a / AZIMUTHS) * 2 * Math.PI);
    const cos = Math.cos((a / AZIMUTHS) * 2 * Math.PI);
    let top = -Infinity;
    let bottom = Infinity;
    let seen = DISTANCES[0];
    DISTANCES.forEach((r, i) => {
      const zoom = r < NEAR_M ? NEAR_ZOOM : FAR_ZOOM;
      const [x, y] = zoom === NEAR_ZOOM ? [nearX, nearY] : [farX, farY];
      const h = heightAt(x + (sin * r) / perPixel(zoom), y - (cos * r) / perPixel(zoom), zoom);
      if (Number.isNaN(h)) return;
      const angle = (h - (r * r) / (2 * VIEW_RADIUS_M) - eye) / r;
      const step = (DISTANCES[i + 1] ?? r) - r;
      if (angle >= top) {
        top = angle;
        seen = r;
        area += r * step;
      }
      bottom = Math.min(bottom, angle);
      if (r <= 1000) lowest = Math.min(lowest, h);
      for (const radius of [1000, 3000]) {
        if (r > radius) continue;
        ring[radius][0] += h * r * step;
        ring[radius][1] += r * step;
      }
    });
    horizon += Math.max(0, Math.atan(top)) / AZIMUTHS;
    farthest += Math.log(seen) / AZIMUTHS;
    depth -= Math.atan(bottom) / AZIMUTHS;
  }
  return {
    ground,
    horizon,
    farthest,
    area,
    depth,
    above1: ground - ring[1000][0] / ring[1000][1],
    above3: ground - ring[3000][0] / ring[3000][1],
    drop: ground - lowest,
  };
}

/** Rank of each value among all huts, 0 to 1. */
function ranks(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const lowerBound = (v) => {
    let [lo, hi] = [0, sorted.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] < v) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return values.map((v) => lowerBound(v) / Math.max(1, sorted.length - 1));
}
const mixRanks = (count, parts) => {
  const ranked = parts.map(([weight, values]) => [weight, ranks(values)]);
  return ranks(Array.from({ length: count }, (_, i) => ranked.reduce((sum, [w, r]) => sum + w * r[i], 0)));
};

const looks = [];
const rated = [];
for (const hut of mountainHuts) {
  const look = lookAround(hut);
  if (!(look.ground >= MIN_ELEVATION_M - 100)) continue;
  if (rated.some((other) => other.name === hut.name && metersBetween(other, hut) < 1000)) continue;
  looks.push(look);
  rated.push({ ...hut, ele: hut.ele || Math.round(look.ground) });
}
const of = (key) => looks.map((l) => l[key]);
const view = mixRanks(rated.length, [
  [0.25, of('horizon').map((h) => -h)],
  [0.2, of('area')],
  [0.2, of('farthest')],
  [0.15, of('depth')],
  [0.2, rated.map((h) => h.ele)],
]);
const free = mixRanks(rated.length, [
  [0.4, of('above1')],
  [0.35, of('above3')],
  [0.25, of('drop')],
]);

// ---- Ways up ----

const drives = new DriveTimes(() => bytesOf('public/drive/roads.bin'));
drives.setHome(MUNICH);
await drives.prepare(SUMMER_DAY);
const network = new TrailNetwork((x, y) => bytesOf(`public/trails/${x}/${y}.bin`));

/** The way with the least effort, counted as in the Cost Benefit score. */
async function easiestWay(hut) {
  const goal = { name: hut.name, kind: 'hut', lng: hut.lng, lat: hut.lat, elevationM: hut.ele };
  const plans = await network.routesTo(goal, {
    season: 'summer',
    driveMinutes: (lng, lat) => drives.minutes(lng, lat),
    max: 3,
  });
  let best = null;
  for (const plan of plans) {
    const drive = drives.minutes(plan.start.lng, plan.start.lat);
    if (drive === null) continue;
    const effort = plan.ascentM * plan.distanceM * drive;
    if (!best || effort < best.effort) best = { plan, effort };
  }
  return best?.plan ?? null;
}

const out = [];
for (const [i, hut] of rated.entries()) {
  let lake = null;
  for (const l of lakes) {
    if (Math.abs(l.lat - hut.lat) > 0.02) continue;
    // A lake far below or above the hut is not at the hut
    const m = metersBetween(hut, l) + Math.max(0, Math.abs(l.ele - hut.ele) - 50) * 6;
    if (m <= 1500 && (!lake || m < lake.m)) lake = { name: l.name, m };
  }
  const way = await easiestWay(hut);
  const atLift = stations.some((s) => Math.abs(s.lat - hut.lat) < 0.004 && metersBetween(hut, s) < 400);
  out.push({
    name: hut.name,
    lng: hut.lng,
    lat: hut.lat,
    ele: hut.ele,
    ...(hut.region && { region: hut.region }),
    view: round(view[i] * 100),
    free: round(free[i] * 100),
    ...(lake && { lake: lake.name, lakeM: round(lake.m, -1) }),
    ...(atLift && { atLift }),
    ...(way && {
      climbM: round(way.ascentM),
      distanceKm: round(way.distanceM / 1000, 1),
      start: [round(way.start.lng, 5), round(way.start.lat, 5)],
      ...(way.start.name && { startName: way.start.name }),
      ...(way.hasFerrata && { ferrata: true }),
      ...(way.hasGlacier && { glacier: true }),
    }),
    ...(hut.beds && { beds: hut.beds }),
    ...(hut.website && { website: hut.website }),
  });
}
await vite.close();
out.sort((a, b) => a.lng - b.lng || a.lat - b.lat);
await writeFile('public/places/hut-views.json', `[\n${out.map((h) => JSON.stringify(h)).join(',\n')}\n]\n`);
console.log(`${out.length} huts, ${out.filter((h) => h.climbM).length} with a way up, ${out.filter((h) => h.lake).length} with a lake`);
