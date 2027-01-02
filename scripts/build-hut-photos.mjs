/**
 * Takes over the photos that Wikidata has chosen for the huts in public/places/hut-views.json, from Wikimedia
 * Commons: public/places/hut-photos.json. For the other huts the app itself looks for one, see src/tour/hut-photos.ts.
 *
 * Usage: node scripts/build-hut-photos.mjs <folder that keeps the answers>
 * Wikimedia allows a cloud computer few requests, so it can take half an hour. The folder lets it go on after a stop.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createServer } from 'vite';

const cache = process.argv[2];
if (!cache) throw new Error('Usage: node scripts/build-hut-photos.mjs <folder for answers>');
await mkdir(cache, { recursive: true });

const vite = await createServer({ server: { middlewareMode: true, ws: false, watch: null }, appType: 'custom', logLevel: 'error' });
const { COMMONS_API, COMMONS_IMAGE, isNamedIn, photoFrom } = await vite.ssrLoadModule('/src/tour/hut-photos.ts');

const WIKIDATA_API = 'https://www.wikidata.org/w/api.php';
/** Wikidata's "mountain hut". */
const MOUNTAIN_HUT = 'Q182676';

const run = promisify(execFile);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
let asked = 0;

/** One request at a time, and as long a break as the site asks for. */
async function ask(api, params) {
  const url = `${api}?${new URLSearchParams({ action: 'query', format: 'json', formatversion: '2', ...params })}`;
  const file = join(cache, `${createHash('sha1').update(url).digest('hex')}.json`);
  if (existsSync(file)) return JSON.parse(await readFile(file, 'utf8'));
  for (let attempt = 0; attempt < 40; attempt++) {
    // curl, because it goes through a proxy without further setup
    const { stdout } = await run('curl', ['-s', '-m', '60', '--compressed', '-A', 'HutPhotoFinder/1.0', '-w', '\n%{http_code} %header{retry-after}', url], { maxBuffer: 2 ** 26 }).catch(() => ({ stdout: '\n0 5' }));
    const at = stdout.lastIndexOf('\n');
    const [status, wait] = stdout.slice(at + 1).split(' ');
    const answer = status === '200' ? JSON.parse(stdout.slice(0, at)) : null;
    if (answer && !answer.error) {
      await writeFile(file, stdout.slice(0, at));
      if (++asked % 20 === 0) console.log(`${asked} requests`);
      await sleep(150);
      return answer;
    }
    await sleep((Number(wait) || 5) * 1000 + 500);
  }
  throw new Error(`No answer: ${url}`);
}

const chunks = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
const meters = (a, b) => Math.hypot((a.lng - b.lng) * 111_320 * Math.cos((a.lat * Math.PI) / 180), (a.lat - b.lat) * 111_320);
const huts = JSON.parse(await readFile('public/places/hut-views.json', 'utf8'));

// ---- The pictures that Wikidata has chosen ----

const ids = [];
for (let sroffset = 0; ; sroffset += 500) {
  const page = await ask(WIKIDATA_API, { list: 'search', srsearch: `haswbstatement:P31=${MOUNTAIN_HUT} haswbstatement:P18`, srlimit: '500', sroffset: String(sroffset) });
  ids.push(...page.query.search.map((s) => s.title));
  if (!page.continue) break;
}
const items = [];
for (const some of chunks(ids, 50)) {
  const { entities } = await ask(WIKIDATA_API, { action: 'wbgetentities', ids: some.join('|'), props: 'claims|labels|aliases' });
  for (const { claims, labels, aliases } of Object.values(entities)) {
    const place = claims?.P625?.[0]?.mainsnak?.datavalue?.value;
    const files = claims?.P18 ?? [];
    const file = (files.find((f) => f.rank === 'preferred') ?? files[0])?.mainsnak?.datavalue?.value;
    if (!place || !file) continue;
    const names = [...Object.values(labels ?? {}), ...Object.values(aliases ?? {}).flat()].map((l) => l.value).join(' ');
    items.push({ lng: place.longitude, lat: place.latitude, file, names });
  }
}
const picked = new Map();
for (const hut of huts) {
  const near = items
    .map((item) => ({ item, m: meters(hut, item), isNamed: isNamedIn(hut.name, item.names) }))
    .filter(({ m, isNamed }) => m < (isNamed ? 1000 : 80))
    .sort((a, b) => Number(b.isNamed) - Number(a.isNamed) || a.m - b.m)[0];
  if (near) picked.set(hut, near.item.file);
}
console.log(`${ids.length} mountain huts with a picture in Wikidata, ${picked.size} of ${huts.length} huts found`);

// ---- Author and licence ----

const photos = new Map();
for (const some of chunks([...new Set(picked.values())], 50)) {
  const { query } = await ask(COMMONS_API, { titles: some.map((f) => `File:${f}`).join('|'), ...COMMONS_IMAGE });
  const asked = new Map((query.normalized ?? []).map((n) => [n.to, n.from]));
  for (const page of query.pages) {
    const photo = photoFrom(page);
    if (photo) photos.set((asked.get(page.title) ?? page.title).replace(/^File:/, ''), photo);
  }
}
const out = huts.flatMap((h) => {
  const photo = photos.get(picked.get(h));
  return photo ? [{ lng: h.lng, lat: h.lat, ...photo }] : [];
});
await writeFile('public/places/hut-photos.json', `[\n${out.map((p) => JSON.stringify(p)).join(',\n')}\n]\n`);
console.log(`${out.length} of ${huts.length} huts have a photo`);
await vite.close();
