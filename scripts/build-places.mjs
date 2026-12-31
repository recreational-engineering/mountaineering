/**
 * Bundles the closed areas, the nature reserves and the huts of the Alps from OpenStreetMap, the Swiss
 * wildlife areas with their winter routes (scripts/read-swiss-zones.py) and the official reserves of
 * Bavaria (scripts/read-bavarian-reserves.py):
 * public/places/zones.json, reserves.json, zone-routes.json and huts.json.
 *
 *   osmium tags-filter alps.osm.pbf wr/boundary=protected_area,national_park wr/leisure=nature_reserve \
 *     wr/protection_title nwr/tourism=alpine_hut,wilderness_hut -o places.osm.pbf
 *   echo '{"attributes":{"type":true,"id":true},"linear_tags":false,"area_tags":true}' > export.json
 *   osmium export places.osm.pbf -c export.json --geometry-types=point,polygon -f geojsonseq -o places.geojsonseq
 *   node scripts/build-places.mjs bavaria.geojsonseq places.geojsonseq swiss-zones.geojsonseq
 */
import { createReadStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { markInside, matchOfficial, readHut, readZones, simplifyLine, simplifyRing } from './places-tags.mjs';
import { inAlps } from './vector-tiles.mjs';

const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '../public/places');

/** How far the map can be moved, see ALPS_MAX_BOUNDS. */
const isOnMap = ([lng, lat]) => lng > 3.5 && lng < 18.5 && lat > 42.8 && lat < 49.2;

const files = process.argv.slice(2);
if (files.length === 0) throw new Error('Usage: node scripts/build-places.mjs <places.geojsonseq>...');

const zones = [];
const reserves = [];
const huts = [];
const routes = [];
/** Official reserves, which come first in the input. */
const official = [];

async function* linesOf(paths) {
  for (const path of paths) yield* createInterface({ input: createReadStream(path) });
}
for await (const raw of linesOf(files)) {
  const line = raw.replace(/^\x1e/, '');
  if (!line) continue;
  const { geometry, properties: tags } = JSON.parse(line);
  if (tags.bafu_route) {
    const lines = geometry.type === 'LineString' ? [geometry.coordinates] : geometry.coordinates;
    routes.push(...lines.map(simplifyLine));
    continue;
  }
  if (tags.lfu_id) {
    official.push({ tags, geometry });
    continue;
  }
  // The outline of the authority, with the rules from OpenStreetMap
  const match = matchOfficial(official, tags, geometry);
  if (match) Object.assign(match.tags, tags, { name: match.tags.name });
  else add(geometry, tags);
}
for (const { tags, geometry } of official) add(geometry, tags);

/** 15 m for wide reserves, and less for small ones, which would lose their shape. */
function reserveTolerance(ring) {
  const spans = [0, 1].map((axis) => Math.max(...ring.map((p) => p[axis])) - Math.min(...ring.map((p) => p[axis])));
  return Math.min(15, Math.max(2, Math.hypot(spans[0] * 76_000, spans[1] * 111_320) / 100));
}

function add(geometry, tags) {
  const polygons =
    geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.type === 'MultiPolygon' ? geometry.coordinates : null;
  const start = polygons ? polygons[0][0][0] : geometry.coordinates;

  const hut = readHut(tags);
  if (hut) {
    if (!inAlps(start)) return;
    const ring = polygons?.[0][0];
    const at = ring ? [0, 1].map((axis) => (Math.min(...ring.map((p) => p[axis])) + Math.max(...ring.map((p) => p[axis]))) / 2) : start;
    huts.push({ lng: +at[0].toFixed(5), lat: +at[1].toFixed(5), ...hut });
    return;
  }
  if (!polygons?.some(([outer]) => outer.some(isOnMap))) return;
  const found = readZones(tags);
  if (found.length === 0) return;
  for (const zone of found) {
    const isReserve = zone.rule === 'reserve';
    // Without the outer ring, nothing is left of the area
    const outlines = polygons
      .map((p) => p.map((ring) => simplifyRing(ring, isReserve ? reserveTolerance(p[0]) : undefined)))
      .flatMap(([outer, ...holes]) => (outer ? [[outer, ...holes.filter(Boolean)]] : []));
    if (outlines.length > 0) (isReserve ? reserves : zones).push({ ...zone, polygons: outlines });
  }
}

/** Winter rooms with an entry of their own belong to the hut beside them. */
const WINTER_ROOM = /winter(raum|lager)|biwakraum|local d'hiver|refuge d'hiver|locale invernale/i;
const isBeside = (a, b) => Math.hypot((a.lng - b.lng) * 76_000, (a.lat - b.lat) * 111_320) < 150;
for (const room of huts.filter((h) => WINTER_ROOM.test(h.name))) {
  const hut = huts.find((h) => h !== room && h.kind === 'hut' && !WINTER_ROOM.test(h.name) && isBeside(h, room));
  if (!hut) continue;
  hut.winterRoom = 'yes';
  if (room.beds) hut.winterBeds ??= room.beds;
  huts.splice(huts.indexOf(room), 1);
}

/** A hut is often mapped twice, as a building and as a point. The entry with more details stays. */
const details = (hut) => Object.keys(hut).length;
const kept = [];
const cells = new Map();
for (const hut of huts.sort((a, b) => details(b) - details(a) || a.lng - b.lng)) {
  const [cx, cy] = [Math.floor(hut.lng / 0.002), Math.floor(hut.lat / 0.002)];
  const near = [-1, 0, 1].flatMap((dx) => [-1, 0, 1].flatMap((dy) => cells.get(`${cx + dx},${cy + dy}`) ?? []));
  if (near.some((h) => h.name === hut.name)) continue;
  kept.push(hut);
  const key = `${cx},${cy}`;
  cells.set(key, [...(cells.get(key) ?? []), hut]);
}
kept.sort((a, b) => a.lng - b.lng || a.lat - b.lat);
markInside([...zones, ...reserves]);
for (const list of [zones, reserves]) list.sort((a, b) => a.polygons[0][0][0][0] - b.polygons[0][0][0][0]);

await mkdir(OUT, { recursive: true });
const lines = (items) => `[\n${items.map((item) => JSON.stringify(item)).join(',\n')}\n]\n`;
await writeFile(join(OUT, 'zones.json'), lines(zones));
await writeFile(join(OUT, 'reserves.json'), lines(reserves));
await writeFile(join(OUT, 'zone-routes.json'), lines(routes));
await writeFile(join(OUT, 'huts.json'), lines(kept));
console.log(`${zones.length} zones, ${reserves.length} reserves, ${routes.length} routes, ${kept.length} huts`);
