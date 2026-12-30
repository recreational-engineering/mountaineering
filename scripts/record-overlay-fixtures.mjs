/**
 * Records real Open-Meteo answers and terrain for the locations checked by
 * src/__tests__/overlay-locations.test.ts. Run `npm run data:overlay-fixtures`
 * only to refresh the recording; the tests themselves never use the network.
 */
import { writeFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

const LOCATIONS = [
  { name: 'Zugspitze', lat: 47.4211, lng: 10.9854 },
  { name: 'Innsbruck', lat: 47.2692, lng: 11.4041 },
  { name: 'Aachensee', lat: 47.4567, lng: 11.7072 },
  { name: 'Kitzsteinhorn', lat: 47.1881, lng: 12.6875 },
  { name: 'Matterhorn', lat: 45.9766, lng: 7.6585 },
];
/** Offsets in metres (east, north) of extra points, one on each side of the location. */
const CHECKS = [[0, 0], [0, 600], [600, 0], [0, -600], [-600, 0]];
/** Terrain zoom -> width in pixels of the recorded square; zoom 13 covers all check points. */
const DEM_CROPS = { 9: 64, 11: 64, 13: 128, 14: 64 };

// Must match the lattice in src/data/surface-weather.ts
const [W, S, E, N] = [4.5, 43.5, 17.5, 48.5];
const [COLS, ROWS] = [1024, 640];

const HOURLY =
  'soil_temperature_0cm,precipitation,wind_speed_10m,wind_direction_10m,cloud_cover,snowfall,weather_code,cape';

async function get(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url.slice(0, 120)}`);
  return res;
}

/** Decodes an 8-bit RGB or RGBA PNG without interlacing. */
function decodePng(buf) {
  let pos = 8;
  let width = 0;
  let height = 0;
  let channels = 3;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8 || ![2, 6].includes(data[9]) || data[12] !== 0) throw new Error('Unsupported PNG');
      channels = data[9] === 6 ? 4 : 3;
    } else if (type === 'IDAT') idat.push(data);
    pos += len + 12;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? out[y * stride + i - channels] : 0;
      const b = y > 0 ? out[(y - 1) * stride + i] : 0;
      const c = i >= channels && y > 0 ? out[(y - 1) * stride + i - channels] : 0;
      const p = a + b - c;
      const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      const add = [0, a, b, (a + b) >> 1, paeth][filter];
      out[y * stride + i] = (raw[y * (stride + 1) + 1 + i] + add) & 255;
    }
  }
  return { width, height, channels, data: out };
}

const tileCache = new Map();
async function demTile(z, x, y) {
  const key = `${z}/${x}/${y}`;
  if (!tileCache.has(key)) {
    const res = await get(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${key}.png`);
    tileCache.set(key, decodePng(Buffer.from(await res.arrayBuffer())));
  }
  return tileCache.get(key);
}

/** Heights (whole metres) of crop x crop global pixels centred on the location. */
async function demCrop(lat, lng, z, crop) {
  const n = 2 ** z * 256;
  const rad = (lat * Math.PI) / 180;
  const gx = Math.floor(((lng + 180) / 360) * n) - crop / 2;
  const gy = Math.floor(((1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2) * n) - crop / 2;
  const heights = new Int16Array(crop * crop);
  for (let j = 0; j < crop; j++) {
    for (let i = 0; i < crop; i++) {
      const [px, py] = [gx + i, gy + j];
      const t = await demTile(z, px >> 8, py >> 8);
      const o = ((py & 255) * t.width + (px & 255)) * t.channels;
      heights[j * crop + i] = Math.round(t.data[o] * 256 + t.data[o + 1] + t.data[o + 2] / 256 - 32768);
    }
  }
  return { z, gx, gy, size: crop, heights: Buffer.from(heights.buffer).toString('base64') };
}

function neighbours(lat, lng, step, ring) {
  const x0 = Math.floor((((lng - W) / (E - W)) * COLS) / step) * step;
  const y0 = Math.floor((((lat - S) / (N - S)) * ROWS) / step) * step;
  const out = [];
  for (let j = -ring; j <= 1 + ring; j++) {
    for (let i = -ring; i <= 1 + ring; i++) out.push({ x: x0 + i * step, y: y0 + j * step });
  }
  return out;
}

const nodeLngLat = ({ x, y }) => ({
  lng: Number((W + ((E - W) * x) / COLS).toFixed(5)),
  lat: Number((S + ((N - S) * y) / ROWS).toFixed(5)),
});

const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const keepTimes = [`${tomorrow}T12:00`];

async function forecast(points) {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${points.map((p) => p.lat).join(',')}` +
    `&longitude=${points.map((p) => p.lng).join(',')}&hourly=${HOURLY}&forecast_days=5&timezone=auto`;
  const list = await (await get(url)).json();
  return list.map((r) => {
    const idx = keepTimes.map((t) => r.hourly.time.indexOf(t));
    const hourly = Object.fromEntries(
      Object.entries(r.hourly).map(([k, v]) => [k, idx.map((i) => v[i])])
    );
    return { elevation: r.elevation, hourly };
  });
}

const locations = [];
for (const loc of LOCATIONS) {
  // Full detail around the location, plus the ~4 km points used one step further out
  const nodes = [...neighbours(loc.lat, loc.lng, 1, 1), ...neighbours(loc.lat, loc.lng, 4, 0)].filter(
    (p, i, all) => all.findIndex((q) => q.x === p.x && q.y === p.y) === i
  );
  const checks = CHECKS.map(([east, north]) => ({
    lng: Number((loc.lng + east / (111_320 * Math.cos((loc.lat * Math.PI) / 180))).toFixed(5)),
    lat: Number((loc.lat + north / 111_200).toFixed(5)),
  }));
  const raw = await forecast([...nodes.map(nodeLngLat), ...checks]);
  const dem = [];
  for (const [z, crop] of Object.entries(DEM_CROPS)) {
    dem.push(await demCrop(loc.lat, loc.lng, Number(z), crop));
  }
  locations.push({
    ...loc,
    nodes: nodes.map((p, i) => ({ ...p, raw: raw[i] })),
    checks: checks.map((p, i) => ({ ...p, raw: raw[nodes.length + i] })),
    dem,
  });
  console.log(loc.name, raw.length, 'points');
}

writeFileSync(
  new URL('../src/__tests__/fixtures/overlay-locations.json', import.meta.url),
  JSON.stringify({ recordedAt: new Date().toISOString(), time: keepTimes[0], locations })
);
