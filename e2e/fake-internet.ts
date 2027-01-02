import type { BrowserContext, Route } from '@playwright/test';
import { GeoJSONVT } from '@maplibre/geojson-vt';
import { fromGeojsonVt } from '@maplibre/vt-pbf';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { PNG } from 'pngjs';
import { FINEST_LEVEL, LATTICE_COLS, LATTICE_ROWS } from '../src/data/lattice';

/**
 * Answers every outside address of the app with made-up data, so that the tests give the same
 * result every time, and cuts the whole connection on request.
 */
export class FakeInternet {
  private connected = true;
  /** Outside hosts that no fake answers. */
  readonly unknown = new Set<string>();

  /** The forecast comes as files published with the app, or without those as points from Open-Meteo. */
  constructor(
    private readonly context: BrowserContext,
    private readonly forecastFrom: 'files' | 'points'
  ) {}

  async start(): Promise<void> {
    await this.context.route('**/*', (route) => this.answer(route));
  }

  async cut(): Promise<void> {
    this.connected = false;
    await this.context.setOffline(true);
  }

  async restore(): Promise<void> {
    this.connected = true;
    await this.context.setOffline(false);
  }

  private async answer(route: Route): Promise<void> {
    if (!this.connected) return route.abort('internetdisconnected');
    const url = new URL(route.request().url());
    const send = (contentType: string, body: Buffer | string) =>
      route.fulfill({ contentType, body, headers: { 'access-control-allow-origin': '*' } });
    const numbers = (url.pathname.match(/\d+/g) ?? []).map(Number);
    switch (url.hostname) {
      case 'localhost': {
        const place = url.pathname.split('/places/')[1];
        if (place && place !== 'hut-views.json') return send('application/json', JSON.stringify({ 'huts.json': HUTS, 'zones.json': ZONES, 'reserves.json': RESERVES, 'zone-routes.json': [] }[place] ?? []));
        if (url.pathname.endsWith('/stations.json')) return send('application/json', JSON.stringify(stations()));
        const snow = url.pathname.split('/snow/')[1];
        if (snow) return send('application/octet-stream', snowFile(snow));
        const file = url.pathname.split('/forecast/')[1];
        if (!file) return route.continue();
        if (this.forecastFrom === 'points') return route.fulfill({ status: 404, body: '' });
        return send('application/octet-stream', forecastFile(file));
      }
      case 'tiles.mapterhorn.com': {
        const [z, x, y] = numbers;
        return send('image/png', terrainTile(z, x, y));
      }
      case 'tiles.openfreemap.org':
        return send('application/x-protobuf', mapTile(...(numbers.slice(-3) as [number, number, number])));
      case 'server.arcgisonline.com':
      case 'wmts.geo.admin.ch': {
        const z = numbers[numbers.length - 3];
        return send('image/png', plainTile(SATELLITE_COLORS[z % SATELLITE_COLORS.length]));
      }
      case 'api.open-meteo.com':
        return send('application/json', JSON.stringify(forecast(url.searchParams)));
      case 'view.eumetsat.int':
        if (url.searchParams.get('request') === 'GetCapabilities') {
          const quarter = new Date(Math.floor(Date.now() / 900_000) * 900_000).toISOString();
          return send('text/xml', `<Dimension name="time" default="${quarter}" units="ISO8601">`);
        }
        return send('image/png', clearSky(url.searchParams));
      case 'geocoding-api.open-meteo.com':
        return send('application/json', '{}');
      case 'static.avalanche.report':
        return send('application/json', JSON.stringify(bulletins(url.pathname)));
      case 'raw.githubusercontent.com':
        return send('application/json', '{"version":1,"tours":[]}');
      case 'fonts.googleapis.com':
        return route.abort(); // The page falls back to a font of the device
      default:
        this.unknown.add(url.hostname);
        return route.abort();
    }
  }
}

/** One strong colour per zoom level, so that a picture tells which level the satellite view shows. */
export const SATELLITE_COLORS: Array<[number, number, number]> = [
  [220, 40, 40],
  [40, 200, 40],
  [50, 70, 230],
  [220, 210, 40],
  [210, 50, 210],
];

function plainTile([r, g, b]: [number, number, number]): Buffer {
  const png = new PNG({ width: 256, height: 256 });
  for (let i = 0; i < png.data.length; i += 4) png.data.set([r, g, b, 255], i);
  return PNG.sync.write(png);
}

/** The satellite sees no cloud anywhere, unlike the forecast: green land in the mask, nothing in the heights. */
function clearSky(params: URLSearchParams): Buffer {
  const png = new PNG({ width: Number(params.get('width')), height: Number(params.get('height')) });
  if (params.get('layers')!.endsWith(':clm')) {
    for (let i = 0; i < png.data.length; i += 4) png.data.set([0, 192, 0, 255], i);
  }
  return PNG.sync.write(png);
}

const HUTS = [
  { lng: 11.4, lat: 47.3, name: 'Testhütte', kind: 'hut', beds: 40, winterRoom: 'yes', winterBeds: 8, hours: 'Jun-Oct', phone: '+43 1 234' },
];
/** 380 m east of the hut. */
const stations = () => ({
  v: 1,
  createdAt,
  stations: [{ id: 'slf-T', source: 'slf', name: 'Teststation', lng: 11.405, lat: 47.3, ele: 2100, at: createdAt, snow: 123, change24: 7, wind: 31, gust: 55, dir: 270, temp: -4.2 }],
});
/** Closed around the test's place on every day of the year. */
const ZONES = [
  { name: 'Ruhezone', rule: 'closed', periods: [[701, 630]], polygons: [[[[11, 47], [11.8, 47], [11.8, 47.6], [11, 47.6], [11, 47]]]] },
];

const RESERVES = [{ name: 'Naturschutzgebiet Test', rule: 'reserve', polygons: ZONES[0].polygons }];

/** Snow everywhere, seen on 28 December 2026. */
function snowFile(path: string): Buffer {
  if (path === 'index.json') {
    const tiles: Record<string, Record<string, number[]>> = {};
    for (let z = 6; z <= 11; z++) {
      const x = Math.floor(((11.4 + 180) / 360) * 2 ** z);
      const r = (47.3 * Math.PI) / 180;
      const y = Math.floor(((1 - Math.asinh(Math.tan(r)) / Math.PI) / 2) * 2 ** z);
      tiles[z] = Object.fromEntries([-1, 0, 1].map((d) => [x + d, [y - 1, y, y + 1]]));
    }
    return Buffer.from(JSON.stringify({ v: 1, createdAt: '2026-12-29T00:00:00Z', newest: '2026-12-28', tiles }));
  }
  const day = Date.parse('2026-12-28') / 86_400_000;
  return gzipSync(Buffer.concat([Buffer.from([1, day & 255, day >> 8]), Buffer.alloc(512 * 512, 2)]));
}

/** Ridges every 6 km with faces of up to about 45°. */
function terrainTile(z: number, x: number, y: number): Buffer {
  const size = 256;
  const png = new PNG({ width: size, height: size });
  const world = 40_075_017;
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const east = ((x + (i + 0.5) / size) / 2 ** z) * world;
      const south = ((y + (j + 0.5) / size) / 2 ** z) * world;
      const height = 1800 + 420 * Math.sin((east * 2 * Math.PI) / 6000) + 420 * Math.cos((south * 2 * Math.PI) / 6000);
      const v = height + 32768;
      png.data.set([Math.floor(v / 256), Math.floor(v) % 256, Math.floor((v % 1) * 256), 255], (j * size + i) * 4);
    }
  }
  return PNG.sync.write(png, { deflateLevel: 1 });
}

const box = (w: number, s: number, e: number, n: number, properties: object) => ({
  type: 'Feature' as const,
  properties,
  geometry: { type: 'Polygon' as const, coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] },
});
const collection = (features: unknown[]) => ({ type: 'FeatureCollection', features });

/** Forest everywhere, on the finest level replaced by water. */
const forest = new GeoJSONVT(collection([box(0, 40, 20, 50, { class: 'wood' })]) as never, { maxZoom: 14, indexMaxZoom: 0 });
const lake = new GeoJSONVT(collection([box(0, 40, 20, 50, { class: 'lake' })]) as never, { maxZoom: 14, indexMaxZoom: 0 });
function mapTile(z: number, x: number, y: number): Buffer {
  const layers: Record<string, unknown> = {};
  const land = forest.getTile(z, x, y);
  if (land) layers.landcover = land;
  const water = z === 14 ? lake.getTile(z, x, y) : null;
  if (water) layers.water = water;
  return Buffer.from(fromGeojsonVt(layers as never, { version: 2 }));
}

const HEIGHTS: Record<string, number> = { 925: 760, 850: 1460, 750: 2460, 700: 3010, 600: 4200, 500: 5570 };

function valueOf(name: string, hour: number): number {
  const level = name.match(/_(\d+)hPa$/)?.[1];
  if (name.startsWith('geopotential_height')) return HEIGHTS[level!] ?? 1000;
  if (name.startsWith('cloud_cover')) return 90;
  const values: Record<string, number> = {
    // Every hour a quarter and every day three degrees warmer
    temperature_2m: -20 + (hour % 24) / 4 + Math.floor(hour / 24) * 3,
    precipitation: 1.5,
    rain: 1.5,
    snowfall: 0.4,
    snow_depth: 1.4,
    wind_speed_10m: 45,
    wind_gusts_10m: 70,
    wind_direction_10m: 270,
    weather_code: 63,
    cape: 0,
    freezing_level_height: 1500,
  };
  return values[name] ?? 0;
}

function forecast(params: URLSearchParams): object[] | object {
  const lats = params.get('latitude')!.split(',').map(Number);
  const lngs = params.get('longitude')!.split(',').map(Number);
  const past = Number(params.get('past_days') ?? 0);
  const days = past + Number(params.get('forecast_days') ?? 7);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - past);
  const pad = (n: number) => String(n).padStart(2, '0');
  const time = Array.from({ length: days * 24 }, (_, h) => {
    const t = new Date(start.getFullYear(), start.getMonth(), start.getDate(), h);
    return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}T${pad(t.getHours())}:00`;
  });
  const hourly: Record<string, unknown> = { time };
  for (const name of params.get('hourly')!.split(',')) hourly[name] = time.map((_, h) => valueOf(name, h));
  const list = lats.map((latitude, i) => ({ latitude, longitude: lngs[i], elevation: 1500, hourly }));
  return list.length === 1 ? list[0] : list;
}

const FILE_DAYS = 5;
const FILE_STEPS = 25;
const localDate = (daysAhead: number) => {
  const t = new Date();
  t.setDate(t.getDate() + daysAhead);
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
};
const createdAt = new Date().toISOString();
const files = new Map<string, Buffer>();

/** The same weather in the format that `src/data/forecast-files.ts` reads. */
function forecastFile(path: string): Buffer {
  if (path === 'index.json') {
    const days = Array.from({ length: FILE_DAYS }, (_, d) => ({ date: localDate(d), finest: FINEST_LEVEL }));
    return Buffer.from(JSON.stringify({ v: 3, createdAt, days }));
  }
  const day = Array.from({ length: FILE_DAYS }, (_, d) => localDate(d)).indexOf(path.slice(0, 10));
  const isClouds = path.endsWith('/clouds.bin');
  const key = `${day} ${isClouds}`;
  if (!files.has(key)) files.set(key, gzipSync(isClouds ? cloudFile() : overlayFile(day)));
  return files.get(key)!;
}

/** One value per hour for all points, stored as differences to the hour before. */
const plane = (points: number, code: (hour: number) => number) =>
  Buffer.concat(
    Array.from({ length: FILE_STEPS }, (_, h) => Buffer.alloc(points, (code(h) - (h > 0 ? code(h - 1) : 0) + 256) % 256))
  );

function overlayFile(day: number): Buffer {
  const base = Buffer.alloc(2);
  base.writeInt16LE(-50);
  const temperature = (h: number) => 1 + Math.round((h / 4 + day * 3) / 0.2);
  // Water, wind speed and direction, cloud, snow, lightning, snow height, quality and new snow
  const others = [15, 90, 180, 90, 4, 0, 118, 160, 45, 70];
  return Buffer.concat([base, plane(1024, temperature), ...others.map((v) => plane(1024, () => v + 1))]);
}

function cloudFile(): Buffer {
  const points = (LATTICE_COLS / 4 + 1) * (LATTICE_ROWS / 4 + 1);
  const altitudePoints = (LATTICE_COLS / 8 + 1) * (LATTICE_ROWS / 8 + 1);
  return Buffer.concat([
    Buffer.alloc(points, 76), // Ground at 1500 m
    ...Array.from({ length: 3 }, () => plane(points, () => 91)),
    ...Array.from({ length: 7 }, () => plane(altitudePoints, () => 91)),
    ...Array.from({ length: 7 }, () => plane(altitudePoints, () => 128)),
  ]);
}

const regions = JSON.parse(
  readFileSync(new URL('../src/data/eaws-alps-regions.json', import.meta.url), 'utf8')
) as { features: Array<{ properties: { id: string } }> };

function bulletins(path: string): object {
  const group = path.match(/\d{4}-\d{2}-\d{2}-(.+)\.json$/)?.[1] ?? '';
  const ids = regions.features.map((f) => f.properties.id).filter((id) => id.startsWith(group));
  return {
    bulletins: [
      {
        bulletinID: group,
        regions: ids.map((regionID) => ({ regionID, name: regionID })),
        dangerRatings: [{ mainValue: 'considerable', validTimePeriod: 'all_day' }],
        avalancheProblems: [
          { problemType: 'wind_slab', aspects: ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'], elevation: { lowerBound: '1000' } },
        ],
      },
    ],
  };
}
