/**
 * Bundles the closed areas and the nature reserves of the Alps from OpenStreetMap, the Swiss
 * wildlife areas with their winter routes (scripts/read-swiss-zones.py) and the official reserves of
 * Bavaria (scripts/read-bavarian-reserves.py):
 * public/places/zones.json, reserves.json and zone-routes.json. The huts come from scripts/build-huts.mjs.
 *
 *   osmium tags-filter alps.osm.pbf wr/boundary=protected_area,national_park wr/leisure=nature_reserve \
 *     wr/protection_title -o places.osm.pbf
 *   echo '{"attributes":{"type":true,"id":true},"linear_tags":false,"area_tags":true}' > export.json
 *   osmium export places.osm.pbf -c export.json --geometry-types=polygon -f geojsonseq -o places.geojsonseq
 *   node scripts/build-places.mjs bavaria.geojsonseq places.geojsonseq swiss-zones.geojsonseq
 */
import { createReadStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { markInside, matchOfficial, readZones, simplifyLine, simplifyRing } from './places-tags.mjs';

const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '../public/places');

/** How far the map can be moved, see ALPS_MAX_BOUNDS. */
const isOnMap = ([lng, lat]) => lng > 3.5 && lng < 18.5 && lat > 42.8 && lat < 49.2;

const files = process.argv.slice(2);
if (files.length === 0) throw new Error('Usage: node scripts/build-places.mjs <places.geojsonseq>...');

const zones = [];
const reserves = [];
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

markInside([...zones, ...reserves]);
for (const list of [zones, reserves]) list.sort((a, b) => a.polygons[0][0][0][0] - b.polygons[0][0][0][0]);

await mkdir(OUT, { recursive: true });
const lines = (items) => `[\n${items.map((item) => JSON.stringify(item)).join(',\n')}\n]\n`;
await writeFile(join(OUT, 'zones.json'), lines(zones));
await writeFile(join(OUT, 'reserves.json'), lines(reserves));
await writeFile(join(OUT, 'zone-routes.json'), lines(routes));
console.log(`${zones.length} zones, ${reserves.length} reserves, ${routes.length} routes`);
