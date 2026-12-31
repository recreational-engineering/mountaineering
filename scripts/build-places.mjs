/**
 * Bundles the closed areas and the huts of the Alps from OpenStreetMap:
 * public/places/zones.json and public/places/huts.json.
 *
 *   osmium tags-filter alps.osm.pbf wr/boundary=protected_area,national_park wr/leisure=nature_reserve \
 *     wr/protection_title nwr/tourism=alpine_hut,wilderness_hut -o places.osm.pbf
 *   echo '{"attributes":{"type":true,"id":true},"linear_tags":false,"area_tags":true}' > export.json
 *   osmium export places.osm.pbf -c export.json --geometry-types=point,polygon -f geojsonseq -o places.geojsonseq
 *   node scripts/build-places.mjs places.geojsonseq
 */
import { createReadStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { readHut, readZones, simplifyRing } from './places-tags.mjs';
import { inAlps } from './vector-tiles.mjs';

const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '../public/places');

const file = process.argv[2];
if (!file) throw new Error('Usage: node scripts/build-places.mjs <places.geojsonseq>');

const zones = [];
const huts = [];
for await (const raw of createInterface({ input: createReadStream(file) })) {
  const line = raw.replace(/^\x1e/, '');
  if (!line) continue;
  const { geometry, properties: tags } = JSON.parse(line);
  const polygons =
    geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.type === 'MultiPolygon' ? geometry.coordinates : null;
  const start = polygons ? polygons[0][0][0] : geometry.coordinates;
  if (!inAlps(start)) continue;

  const hut = readHut(tags);
  if (hut) {
    const ring = polygons?.[0][0];
    const at = ring ? [0, 1].map((axis) => (Math.min(...ring.map((p) => p[axis])) + Math.max(...ring.map((p) => p[axis]))) / 2) : start;
    huts.push({ lng: +at[0].toFixed(5), lat: +at[1].toFixed(5), ...hut });
    continue;
  }
  const found = polygons ? readZones(tags) : [];
  if (found.length === 0) continue;
  const rings = polygons.map((p) => p.map(simplifyRing).filter(Boolean)).filter((p) => p.length > 0);
  if (rings.length > 0) zones.push(...found.map((zone) => ({ ...zone, polygons: rings })));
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
zones.sort((a, b) => a.polygons[0][0][0][0] - b.polygons[0][0][0][0]);

await mkdir(OUT, { recursive: true });
const lines = (items) => `[\n${items.map((item) => JSON.stringify(item)).join(',\n')}\n]\n`;
await writeFile(join(OUT, 'zones.json'), lines(zones));
await writeFile(join(OUT, 'huts.json'), lines(kept));
console.log(`${zones.length} zones, ${kept.length} huts`);
