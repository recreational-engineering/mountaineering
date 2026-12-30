/**
 * Builds the bundled vector tiles in public/hiking/ (marked hiking routes) from OpenStreetMap.
 *
 * The input is made with osmium-tool from any OSM extract that covers the Alps:
 *   osmium tags-filter alps.osm.pbf r/route=hiking,foot -o hiking.osm.pbf
 *   osmium cat hiking.osm.pbf -f opl -o hiking.opl
 *
 * Usage: node --max-old-space-size=8000 scripts/build-hiking-map.mjs <hiking.opl>
 */
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { inAlps, oplTags, writeTiles } from './vector-tiles.mjs';

/** Long-distance, regional and local routes. */
const KIND = { iwn: 0, nwn: 0, rwn: 1 };
const KIND_NAMES = ['far', 'regional', 'local'];
const MAX_ROUTES_IN_LABEL = 3;

/** Lines keep their shape to within this distance. */
const TOLERANCE_M = 5;

/** Positions by node id. The input has ids in rising order, and is too large for a Map. */
let capacity = 1 << 20;
let count = 0;
let ids = new Float64Array(capacity);
let coords = new Float64Array(capacity * 2);

function addNode(id, lng, lat) {
  if (count > 0 && id <= ids[count - 1]) throw new Error('Node ids must be in rising order');
  if (count === capacity) {
    capacity *= 2;
    const grow = (old, size) => {
      const next = new Float64Array(size);
      next.set(old);
      return next;
    };
    ids = grow(ids, capacity);
    coords = grow(coords, capacity * 2);
  }
  ids[count] = id;
  coords[count * 2] = lng;
  coords[count * 2 + 1] = lat;
  count++;
}

/** Index of a node, or -1 when the extract does not hold it. */
function findNode(id) {
  let lo = 0;
  let hi = count - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ids[mid] === id) return mid;
    if (ids[mid] < id) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}
const position = (n) => [coords[n * 2], coords[n * 2 + 1]];

/** Douglas-Peucker in metres. */
function simplify(points) {
  const mLat = 111_320;
  const mLng = mLat * Math.cos((points[0][1] * Math.PI) / 180);
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const ax = points[a][0] * mLng;
    const ay = points[a][1] * mLat;
    const dx = points[b][0] * mLng - ax;
    const dy = points[b][1] * mLat - ay;
    const len2 = dx * dx + dy * dy;
    let worst = TOLERANCE_M;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const px = points[i][0] * mLng - ax;
      const py = points[i][1] * mLat - ay;
      const t = len2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
      const d = Math.hypot(px - t * dx, py - t * dy);
      if (d > worst) {
        worst = d;
        at = i;
      }
    }
    if (at < 0) continue;
    keep[at] = 1;
    stack.push([a, at], [at, b]);
  }
  return points.filter((_, i) => keep[i]);
}

const ways = new Map();
const routes = [];

const file = process.argv[2];
if (!file) throw new Error('Usage: node scripts/build-hiking-map.mjs <hiking.opl>');
for await (const line of createInterface({ input: createReadStream(file) })) {
  const fields = line.split(' ');
  const id = fields[0].slice(1);
  if (line.startsWith('n')) {
    const at = (axis) => Number(fields.find((f) => f.startsWith(axis)).slice(1));
    addNode(Number(id), at('x'), at('y'));
  } else if (line.startsWith('w')) {
    const refs = fields.find((f) => f.startsWith('N'))?.slice(1);
    if (!refs) continue;
    const line = refs.split(',').map((r) => findNode(Number(r.slice(1).split('x')[0])));
    ways.set(id, Int32Array.from(line.filter((n) => n >= 0)));
  } else if (line.startsWith('r')) {
    const tags = oplTags(line);
    if (tags.route !== 'hiking' && tags.route !== 'foot') continue;
    if (tags.state === 'proposed') continue;
    const members = fields.find((f) => f.startsWith('M'))?.slice(1).split(',') ?? [];
    routes.push({
      kind: KIND[tags.network] ?? 2,
      label: (tags.ref ?? tags.name ?? '').trim(),
      ways: members.filter((m) => m.startsWith('w')).map((m) => m.slice(1).split('@')[0]),
    });
  }
}

/** One way often carries several routes. It is drawn once, as the most important of them. */
const byWay = new Map();
for (const route of routes) {
  for (const id of route.ways) {
    if (!ways.has(id)) continue;
    const entry = byWay.get(id) ?? { kind: 2, labels: new Map() };
    entry.kind = Math.min(entry.kind, route.kind);
    if (route.label) entry.labels.set(route.label, Math.min(route.kind, entry.labels.get(route.label) ?? 9));
    byWay.set(id, entry);
  }
}

const groups = new Map();
for (const [id, { kind, labels }] of byWay) {
  const line = ways.get(id);
  if (line.length < 2 || !inAlps(position(line[0]))) continue;
  const label = [...labels]
    .sort((a, b) => a[1] - b[1] || a[0].length - b[0].length || a[0].localeCompare(b[0]))
    .slice(0, MAX_ROUTES_IN_LABEL)
    .map(([l]) => l)
    .join(' · ');
  const key = `${kind}|${label}`;
  if (!groups.has(key)) groups.set(key, { kind, label, lines: [] });
  groups.get(key).lines.push(line);
}

/** Joins lines that share an end, so that names have room and the tiles stay small. */
function joinLines(lines) {
  const byEnd = new Map();
  const add = (n, l) => byEnd.set(n, [...(byEnd.get(n) ?? []), l]);
  for (const l of lines) {
    add(l[0], l);
    add(l.at(-1), l);
  }
  const used = new Set();
  const out = [];
  const extend = (chain) => {
    for (;;) {
      const end = chain.at(-1);
      const next = (byEnd.get(end) ?? []).find((l) => !used.has(l));
      if (!next) return chain;
      used.add(next);
      chain.push(...(next[0] === end ? next : [...next].reverse()).slice(1));
    }
  };
  for (const l of lines) {
    if (used.has(l)) continue;
    used.add(l);
    out.push(extend(extend([...l]).reverse()));
  }
  return out;
}

const layers = { route: [], route_local: [] };
for (const { kind, label, lines } of groups.values()) {
  const properties = { kind: KIND_NAMES[kind], ...(label && { label }) };
  for (const line of joinLines(lines)) {
    layers[kind === 2 ? 'route_local' : 'route'].push({
      type: 'Feature',
      properties,
      geometry: { type: 'LineString', coordinates: simplify(line.map(position)) },
    });
  }
}

const written = await writeTiles(
  'hiking',
  { route_local: { features: layers.route_local, minZoom: 10 }, route: { features: layers.route } },
  4096
);
console.log({
  points: Object.values(layers).flat().reduce((n, f) => n + f.geometry.coordinates.length, 0),
  route: layers.route.length, route_local: layers.route_local.length, ...written });
