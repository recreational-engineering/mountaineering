/**
 * Collects what the weather stations of the Alps measured last: node scripts/build-stations.mjs <out.json>
 *
 * The SLF asks that apps do not send their visitors to its service, so this runs once for each
 * publication. A service that does not answer is left out. Fails only when none answers.
 */
import { writeFile } from 'node:fs/promises';
import { readEuregio, readGeosphere, readSlf, readSlfByHand, withoutDoubles } from './stations-read.mjs';
import { inAlps } from './vector-tiles.mjs';

const SLF = 'https://measurement-api.slf.ch/public/api';
const TAWES = 'https://dataset.api.hub.geosphere.at/v1/station/current/tawes-v1-10min';
const EUREGIO = 'https://static.avalanche.report/weather_stations/stations.geojson';

const out = process.argv[2];
if (!out) throw new Error('Usage: node scripts/build-stations.mjs <out.json>');

async function get(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(40_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      if (attempt === 3) throw new Error(`${url.split('?')[0]}: ${err.message}`);
      await new Promise((done) => setTimeout(done, attempt * 5000));
    }
  }
}

const now = Date.now();
const services = {
  slf: async () => readSlf(...(await Promise.all([get(`${SLF}/imis/stations`), get(`${SLF}/imis/measurements`)])), now),
  'slf by hand': async () =>
    readSlfByHand(...(await Promise.all([get(`${SLF}/study-plot/stations`), get(`${SLF}/study-plot/measurements`)])), now),
  geosphere: async () => {
    const meta = await get(`${TAWES}/metadata`);
    const ids = meta.stations.filter((s) => s.is_active && inAlps([s.lon, s.lat])).map((s) => s.id);
    return readGeosphere(meta, await get(`${TAWES}?parameters=TL,FF,FFX,DD,SCHNEE&station_ids=${ids.join(',')}`), now);
  },
  euregio: async () => readEuregio(await get(EUREGIO), now),
};

const stations = [];
for (const [name, result] of Object.entries(services).map(([name, read]) => [name, read()])) {
  try {
    const found = (await result).filter((s) => inAlps([s.lng, s.lat]));
    console.log(`${name}: ${found.length} stations`);
    stations.push(...found);
  } catch (err) {
    console.log(`::warning::No measurements from ${name}. ${err.message}`);
  }
}
if (stations.length === 0) throw new Error('No measurements at all');

const kept = withoutDoubles(stations);
await writeFile(out, JSON.stringify({ v: 1, createdAt: new Date(now).toISOString(), stations: kept }));
console.log(`${kept.length} stations, ${kept.filter((s) => s.snow !== undefined).length} with snow, ${kept.filter((s) => s.wind !== undefined).length} with wind`);
