// @ts-expect-error the app itself has no Node types
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ForecastFiles } from '../data/forecast-files';
import { FINEST_LEVEL, LATTICE_COLS, LATTICE_ROWS } from '../data/lattice';
import { MeasuredPrecip, type LoadJson, type LoadPictures } from '../data/measured-precip';
import { readPrecipFile } from '../data/measured-precip-files';
import { mmOfCode, pictureIndex, pictureSize, PRECIP_SOURCES, precipPictureOf, trustAt, type PrecipSourceId } from '../data/measured-precip-sources';
import { createMemoryOfflineAdapter, setTestMemoryStore } from '../data/offline-store';
import { SatelliteClouds } from '../data/satellite-clouds';
import { sliderTimeToUtc } from '../data/sun';
import { latticeToLngLat, SurfaceWeatherStore } from '../data/surface-weather';
import { setDeviceOnlineForTest } from '../platform/ios';
import { observedLabel } from '../ui/bottom-bar';

const DATE = '2027-01-02';
const HOUR = 3_600_000;
/** 12:00 in the Alps. */
const NEWEST = Date.parse('2027-01-02T11:00:00Z');
const INNSBRUCK: [number, number] = [11.4, 47.27];
const BERN: [number, number] = [7.45, 46.95];
const GRENOBLE: [number, number] = [5.72, 45.19];

const nodeAt = ([lng, lat]: [number, number], level = FINEST_LEVEL) => {
  const step = 1 << (FINEST_LEVEL - level);
  const x = Math.round((((lng - 4.5) / 13) * LATTICE_COLS) / step) * step;
  const y = Math.round((((lat - 43.5) / 5) * LATTICE_ROWS) / step) * step;
  return { x, y };
};
const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`./fixtures/precip/${name}.h5`, import.meta.url))).buffer;

/** The same amount everywhere. */
const flat = (id: PrecipSourceId, mm: number) => new Uint8Array(pictureSize(id)).fill(1 + mm * 10);

beforeEach(() => {
  setTestMemoryStore(createMemoryOfflineAdapter());
  vi.useFakeTimers({ toFake: ['Date'], now: NEWEST + 20 * 60_000 });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  setTestMemoryStore(null);
  setDeviceOnlineForTest(true);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('files of the weather services', () => {
  it('reads the hour, the place and the amount from a Swiss file', () => {
    const [[end, picture]] = readPrecipFile('meteoswiss', fixture('meteoswiss'));
    expect(new Date(end).toISOString()).toBe('2027-01-02T11:00:00.000Z');
    const { x, y } = nodeAt(BERN);
    expect(mmOfCode(picture[pictureIndex('meteoswiss', FINEST_LEVEL, x, y)])).toBe(2);
  });

  it('reads every hour and the unit from an Austrian file', () => {
    const hours = readPrecipFile('geosphere', fixture('geosphere'));
    expect(hours).toHaveLength(25);
    expect(new Date(hours[11][0]).toISOString()).toBe('2027-01-02T11:00:00.000Z');
    const { x, y } = nodeAt(INNSBRUCK);
    for (const level of [7, 5, 2]) {
      const node = nodeAt(INNSBRUCK, level);
      expect(mmOfCode(hours[11][1][pictureIndex('geosphere', level, node.x, node.y)])).toBe(3);
    }
    expect(mmOfCode(hours[3][1][pictureIndex('geosphere', FINEST_LEVEL, x, y)])).toBe(1);
  });

  // Computed with PROJ
  it.each([
    ['meteoswiss', 7.45, 46.95, 2_600_865, 1_199_880],
    ['meteoswiss', 9.5, 46.2, 2_759_099, 1_118_594],
    ['geosphere', 11.4, 47.3, 253_902, 379_653],
    ['geosphere', 16.5, 47.5, 638_497, 404_908],
  ] as const)('finds places on the map of %s', (id, lng, lat, px, py) => {
    const [x, y] = PRECIP_SOURCES[id].project(lng, lat);
    expect(Math.abs(x - px)).toBeLessThan(100);
    expect(Math.abs(y - py)).toBeLessThan(100);
  });

  it('shows the mean of the finer points when zoomed out, and nothing where nothing was measured', () => {
    const { x, y } = nodeAt(INNSBRUCK, 6);
    const { lng, lat } = latticeToLngLat(x, y);
    const [px, py] = PRECIP_SOURCES.geosphere.project(lng, lat);
    // 8 mm on a strip less than 1 km wide, dry on both sides, no data far in the west
    const cols = 401;
    const values = Float32Array.from({ length: cols * 401 }, (_, i) => (i % cols < 150 ? -999 : i % cols === 200 ? 8 : 0));
    const grid = { values, offset: 0, cols, rows: 401, x: px - 200 * 1000, y: py - 200 * 1000, dx: 1000, dy: 1000, unit: 1 };
    const picture = precipPictureOf('geosphere', grid);
    const at = (level: number, px = x) => mmOfCode(picture[pictureIndex('geosphere', level, px, y)]);
    expect(at(7)).toBeGreaterThan(7);
    expect(at(6)).toBeGreaterThan(3);
    expect(at(6)).toBeLessThan(5);
    expect(at(7, nodeAt([10, 47.3]).x)).toBeNaN();
  });
});

describe('where measurements count', () => {
  it('uses each service at home and the forecast where neither has gauges', () => {
    expect(trustAt(...BERN)).toEqual({ meteoswiss: 1, geosphere: 0 });
    expect(trustAt(...INNSBRUCK)).toEqual({ meteoswiss: 0, geosphere: 1 });
    expect(trustAt(...GRENOBLE)).toEqual({ meteoswiss: 0, geosphere: 0 });
    // Garmisch and Sterzing lie close to Austria, Munich does not
    expect(trustAt(11.1, 47.49).geosphere).toBeGreaterThan(0.9);
    expect(trustAt(11.43, 46.9).geosphere).toBeGreaterThan(0.9);
    expect(trustAt(11.57, 48.14).geosphere).toBe(0);
  });

  it('never jumps at a border', () => {
    for (let lat = 45.5; lat < 48.5; lat += 0.05) {
      let last = trustAt(5, lat);
      for (let lng = 5; lng < 17.5; lng += 0.013) {
        const now = trustAt(lng, lat);
        expect(now.meteoswiss + now.geosphere).toBeLessThanOrEqual(1.0001);
        expect(Math.abs(now.meteoswiss - last.meteoswiss), `${lng} ${lat}`).toBeLessThan(0.12);
        expect(Math.abs(now.geosphere - last.geosphere), `${lng} ${lat}`).toBeLessThan(0.12);
        last = now;
      }
    }
  });

  it('has data wherever a measurement counts', () => {
    for (let y = 0; y <= LATTICE_ROWS; y += 8) {
      for (let x = 0; x <= LATTICE_COLS; x += 8) {
        const { lng, lat } = latticeToLngLat(x, y);
        for (const [id, share] of Object.entries(trustAt(lng, lat)) as Array<[PrecipSourceId, number]>) {
          if (share > 0) expect(pictureIndex(id, FINEST_LEVEL, x, y), `${id} ${lng} ${lat}`).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });
});

/** Both services with the same amount in every hour up to the newest. */
function services(mm: number, newest: () => number = () => NEWEST) {
  const urls: string[] = [];
  const json: LoadJson = async (url) => {
    urls.push(url);
    if (url.endsWith('/metadata')) return { end_time: new Date(newest()).toISOString() };
    const day = url.match(/(\d{8})-ch$/)![1];
    const start = Date.parse(day.replace(/(\d{4})(\d\d)(\d\d)/, '$1-$2-$3'));
    const dayOfYear = String((start - Date.UTC(Number(day.slice(0, 4)), 0, 1)) / (24 * HOUR) + 1).padStart(3, '0');
    const assets: Record<string, { href: string }> = {};
    for (let t = start; t < start + 24 * HOUR && t <= newest(); t += HOUR) {
      const name = `cpc${day.slice(2, 4)}${dayOfYear}${new Date(t).toISOString().slice(11, 13)}003_00060.001.h5`;
      assets[name] = { href: `swiss:${t}` };
    }
    assets['rzc270021100vl.801.h5'] = { href: 'another product' };
    return { assets };
  };
  const pictures: LoadPictures = async (id, url) => {
    urls.push(url);
    if (id === 'meteoswiss') return [[Number(url.slice(6)), flat(id, mm)]];
    const { searchParams } = new URL(url);
    const [from, to] = ['start', 'end'].map((k) => Date.parse(`${searchParams.get(k)}Z`));
    return Array.from({ length: (to - from) / HOUR + 1 }, (_, k) => [from + k * HOUR, flat(id, mm)]);
  };
  return { json, pictures, urls };
}

/** A forecast with the same weather everywhere in every hour. */
function forecastFiles(mm: number, cloudPct: number, snowShare: number | null) {
  const planes = [0, mm * 10, 0, 0, cloudPct, 0, 0, 0, 0, 0, 0, ...(snowShare === null ? [] : [snowShare * 100])];
  const points = 32 * 32;
  const tile = new Uint8Array(2 + planes.length * 25 * points);
  // Hours are stored as differences, so only the first one is not 0
  planes.forEach((code, p) => tile.fill(1 + code, 2 + p * 25 * points, 2 + (p * 25 + 1) * points));
  const packed = new Response(new Response(tile).body!.pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
  const index = { v: snowShare === null ? 3 : 4, createdAt: new Date().toISOString(), days: [{ date: DATE, finest: FINEST_LEVEL }] };
  return new ForecastFiles(async (path) =>
    path.startsWith('index') ? new TextEncoder().encode(JSON.stringify(index)).buffer : packed
  );
}

describe('measured precipitation on the map', () => {
  async function storeWith(measuredMm: number, forecast: ForecastFiles) {
    const { json, pictures } = services(measuredMm);
    const precip = new MeasuredPrecip(json, pictures);
    const points = 257 * 161;
    const land = Uint8Array.from({ length: points * 4 }, (_, i) => [0, 192, 0, 255][i & 3]);
    const clouds = new SatelliteClouds(async () => NEWEST, async () => land);
    await Promise.all([precip.load([DATE], 12), clouds.load([DATE], 12)]);
    const store = new SurfaceWeatherStore(forecast, { precip, clouds });
    for (const place of [INNSBRUCK, GRENOBLE]) {
      await store.ensureView([place[0] - 0.1, place[1] - 0.1, place[0] + 0.1, place[1] + 0.1], place, 10, [DATE]);
    }
    const at = (field: Parameters<typeof store.sample>[0], hour: number, place = INNSBRUCK) =>
      store.sample(field, ...place, `${DATE}T${String(hour).padStart(2, '0')}:00`)!.value;
    return { store, at };
  }

  it('replaces the forecast in past hours and fades into it within three hours', async () => {
    const { at } = await storeWith(3, forecastFiles(0, 90, 0.25));
    expect([0, 7, 12].map((h) => at('precip', h))).toEqual([3, 3, 3].map((v) => expect.closeTo(v)));
    expect([13, 14, 15, 20].map((h) => at('precip', h))).toEqual([2, 1, 0, 0].map((v) => expect.closeTo(v)));
    // What fell is snow or rain as the forecast has it for the temperature, also where it expected none
    expect(at('snow', 12)).toBeCloseTo(0.75);
    // The sky is that of the satellite
    expect(at('cloud', 12)).toBeCloseTo(0);
    expect(at('cloud', 20)).toBeCloseTo(90);
  });

  it('dries the map where it did not rain, and leaves places without gauges alone', async () => {
    const { at } = await storeWith(0, forecastFiles(2, 90, 1));
    expect(at('precip', 10)).toBeCloseTo(0);
    expect(at('snow', 10)).toBeCloseTo(0);
    expect(at('precip', 10, GRENOBLE)).toBeCloseTo(2);
    expect(at('cloud', 10, GRENOBLE)).toBeCloseTo(0);
  });

  it('keeps the forecast of older files, which do not tell snow from rain in dry hours', async () => {
    const { at } = await storeWith(0, forecastFiles(2, 90, null));
    expect(at('precip', 10)).toBeCloseTo(2);
  });
});

describe('loading', () => {
  it('asks for the past hours of a day once and for nothing on later days', async () => {
    const { json, pictures, urls } = services(1);
    const precip = new MeasuredPrecip(json, pictures);
    await precip.load(['2027-01-03'], 12);
    expect(urls).toEqual([]);
    let drawn = 0;
    await precip.load([DATE], 12, () => drawn++);
    expect(drawn).toBeGreaterThan(0);
    expect(drawn).toBeLessThanOrEqual(6);
    // 0:00 to 12:00 in the Alps, the first one on the day before in UTC
    expect(urls.filter((u) => u.startsWith('swiss:'))).toHaveLength(13);
    expect(urls.filter((u) => u.includes('inca') && !u.endsWith('metadata')).length).toBeLessThanOrEqual(3);
    const before = urls.length;
    await precip.load([DATE], 12);
    expect(urls).toHaveLength(before);
  });

  it('asks only the services whose area is in view', async () => {
    const { json, pictures, urls } = services(1);
    const precip = new MeasuredPrecip(json, pictures);
    await precip.load([DATE], 12, undefined, [12.8, 47, 13.4, 47.4]);
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.filter((u) => /swiss|geo\.admin/.test(u))).toEqual([]);
    await precip.load([DATE], 12, undefined, [7.2, 46.5, 7.8, 47]);
    expect(urls.filter((u) => u.startsWith('swiss:'))).toHaveLength(13);
  });

  it('looks for a newer hour once it can be there', async () => {
    let newest = NEWEST;
    const { json, pictures, urls } = services(1, () => newest);
    const precip = new MeasuredPrecip(json, pictures);
    await precip.load([DATE], 12);
    const before = urls.length;
    newest += HOUR;
    vi.setSystemTime(NEWEST + 50 * 60_000);
    await precip.load([DATE], 12);
    expect(urls).toHaveLength(before);
    vi.setSystemTime(NEWEST + 66 * 60_000);
    await precip.load([DATE], 12);
    expect(precip.dayOf(DATE, ...INNSBRUCK).newestHour).toBe(13);
  });

  it('fills the evening when the app was last open in the afternoon before', async () => {
    let newest = NEWEST;
    const { json, pictures } = services(1, () => newest);
    const precip = new MeasuredPrecip(json, pictures);
    await precip.load([DATE], 12);
    newest = Date.parse('2027-01-03T06:00Z');
    vi.setSystemTime(newest + 20 * 60_000);
    await precip.load([DATE], 12);
    expect(precip.dayOf(DATE, ...BERN).weights).toEqual(Array(24).fill(1));
  });

  it('shows the other hours when a service lacks the ones around the shown hour', async () => {
    const { json, pictures } = services(1);
    const gaps: LoadJson = async (url) => {
      const item = (await json(url)) as { assets?: Record<string, unknown> };
      for (const name of Object.keys(item.assets ?? {})) if (/^cpc27\d{3}0[567]/.test(name)) delete item.assets![name];
      return item;
    };
    const precip = new MeasuredPrecip(gaps, pictures);
    await precip.load([DATE], 7);
    // 5:00 to 7:00 in UTC
    expect(precip.dayOf(DATE, ...BERN).weights.slice(4, 11)).toEqual([1, 1, 0, 0, 0, 1, 1]);
  });

  it('keeps one service when the other fails, and the last hours without a connection', async () => {
    const { json, pictures } = services(2);
    const noSwiss: LoadJson = (url) => (url.includes('geo.admin') ? Promise.reject(new Error('down')) : json(url));
    const precip = new MeasuredPrecip(noSwiss, pictures);
    await precip.load([DATE], 12);
    expect(precip.dayOf(DATE, ...INNSBRUCK).weights[10]).toBe(1);
    expect(precip.dayOf(DATE, ...BERN)).toEqual({ weights: Array(24).fill(0), newestHour: null });

    setDeviceOnlineForTest(false);
    const later = new MeasuredPrecip(() => Promise.reject(new Error('offline')), () => Promise.reject(new Error('offline')));
    await later.load([DATE], 12);
    const { x, y } = nodeAt(INNSBRUCK);
    expect(later.seriesAt(DATE, FINEST_LEVEL, x, y)!.mm[10]).toBeCloseTo(2);
  });

  it('tells the time slider what was measured at a place', async () => {
    const { json, pictures } = services(1);
    const precip = new MeasuredPrecip(json, pictures);
    await precip.load([DATE], 12);
    const here = precip.dayOf(DATE, ...INNSBRUCK);
    expect(here.weights.slice(11, 16)).toEqual([1, 1, 2 / 3, 1 / 3, 0].map((v) => expect.closeTo(v)));
    expect(observedLabel(here, 'Measured')).toBe('Measured 12:00');
    expect(observedLabel(precip.dayOf(DATE, ...GRENOBLE), 'Measured')).toBe('');
    expect(sliderTimeToUtc(DATE, here.newestHour!)).toBe(NEWEST);
  });
});
