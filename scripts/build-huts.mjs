/**
 * Bundles the huts of the Alps from OpenStreetMap: public/places/huts.json.
 *
 *   cd scripts/osm-extract && go run . -dir <folder> bounds relations nodes ways resolve
 *   node scripts/build-huts.mjs <folder>/out/huts.ndjson
 */
import { readFile, writeFile } from 'node:fs/promises';
import { mergeHuts, readHut } from './places-tags.mjs';
import { inAlps } from './vector-tiles.mjs';

const file = process.argv[2];
if (!file) throw new Error('Usage: node scripts/build-huts.mjs <huts.ndjson>');

const entries = [];
for (const line of (await readFile(file, 'utf8')).split('\n')) {
  if (!line) continue;
  const { lon, lat, t } = JSON.parse(line);
  const hut = inAlps([lon, lat]) && readHut(t);
  if (hut) entries.push({ lng: +lon.toFixed(5), lat: +lat.toFixed(5), ...hut });
}
const huts = mergeHuts(entries);
await writeFile(new URL('../public/places/huts.json', import.meta.url), `[\n${huts.map((h) => JSON.stringify(h)).join(',\n')}\n]\n`);
console.log(`${huts.length} huts`);
