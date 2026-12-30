import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALPS_WEATHER_BBOX } from '../config/alps';
import { drawnCover, FIELD_COLS, fieldPosition, type CloudField } from '../data/cloud-field';
import {
  CLOUD_VARS,
  CloudForecastStore,
  cloudNodesForView,
  FINEST_CLOUD_LEVEL,
} from '../data/cloud-forecast';
import { resetOpenMeteoBudget } from '../data/open-meteo-budget';
import { latticeToLngLat, levelSpacingKm } from '../data/surface-weather';
import { makeGrid } from './cloud-fixtures';

const TIMES = ['2026-12-30T11:00', '2026-12-30T12:00', '2026-12-30T13:00'];
const base = { ...makeGrid('base', ALPS_WEATHER_BBOX), times: TIMES.slice(1) };
const HERE: [number, number] = [11.4, 47.27];

/** Raw low cloud cover that differs from point to point and from hour to hour. */
const rawCover = (lng: number, lat: number, hour: number) =>
  Math.round(25 + 20 * Math.sin(lng * 9 + lat * 7) + hour * 2);

const respond = (url: string) => {
  const q = new URL(url).searchParams;
  const lats = q.get('latitude')!.split(',').map(Number);
  return q.get('longitude')!.split(',').map((lngText, i) => {
    const lng = Number(lngText);
    const series = TIMES.map((_, h) => rawCover(lng, lats[i], h));
    return { elevation: 800, hourly: { time: TIMES, cloud_cover_low: series, cloud_cover_mid: [0, 0, 0], cloud_cover_high: [0, 0, 0], cloud_cover_850hPa: series } };
  });
};

const coverAt = (field: CloudField, lng: number, lat: number) => {
  const { col, row } = fieldPosition(lng, lat);
  return field.low[(Math.round(row) * FIELD_COLS + Math.round(col)) * 4];
};

describe('CloudForecastStore', () => {
  let requests: string[];
  beforeEach(() => {
    resetOpenMeteoBudget();
    requests = [];
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', async (url: string) => {
      requests.push(url);
      return { ok: true, json: async () => respond(url) };
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('loads points about 3 km apart where the map is zoomed in', () => {
    expect(levelSpacingKm(FINEST_CLOUD_LEVEL)).toBeLessThan(3.6);
    const [detail] = cloudNodesForView(HERE, 11);
    const lngs = [...new Set(detail.map((p) => p.x))].sort((a, b) => a - b);
    expect(latticeToLngLat(lngs[1], 0).lng - latticeToLngLat(lngs[0], 0).lng).toBeLessThan(0.052);
  });

  it('stays within the free request limit for one view, at every zoom', () => {
    expect(CLOUD_VARS.length).toBeLessThanOrEqual(10);
    for (let zoom = 4; zoom <= 16; zoom += 0.5) {
      const keys = new Set(cloudNodesForView(HERE, zoom).flat().map((p) => `${p.x},${p.y}`));
      expect(keys.size).toBeLessThan(560);
    }
  });

  it('shows the raw forecast at its points, hour by hour', async () => {
    const store = new CloudForecastStore();
    await store.ensureView(HERE, 11);
    for (const p of cloudNodesForView(HERE, 11)[0].filter((_, i) => i % 17 === 0)) {
      const { lng, lat } = latticeToLngLat(p.x, p.y);
      for (const h of [1, 2]) {
        const field = store.getField(base, TIMES[h]);
        expect(coverAt(field, lng, lat)).toBeCloseTo(drawnCover(rawCover(lng, lat, h) / 100), 5);
      }
    }
  });

  it('keeps every visible cloud unchanged while the map moves', async () => {
    const store = new CloudForecastStore();
    await store.ensureView(HERE, 11);
    const before = store.getField(base, TIMES[1]);
    const count = requests.length;

    // Tilting and turning do not change centre and zoom, so nothing is loaded or rebuilt
    await store.ensureView(HERE, 11);
    expect(requests).toHaveLength(count);
    expect(store.getField(base, TIMES[1])).toBe(before);

    resetOpenMeteoBudget();
    await store.ensureView([HERE[0] + 0.3, HERE[1]], 11);
    expect(requests.length).toBeGreaterThan(count);
    const after = store.getField(base, TIMES[1]);
    // A screen of 1200 x 700 pixels around the first position
    let compared = 0;
    const halfLng = (360 / (512 * 2 ** 11)) * 600;
    for (let lng = HERE[0] - halfLng; lng <= HERE[0] + halfLng; lng += 0.02) {
      for (let lat = HERE[1] - halfLng * 0.4; lat <= HERE[1] + halfLng * 0.4; lat += 0.02) {
        const { col, row } = fieldPosition(lng, lat);
        const o = (Math.round(row) * FIELD_COLS + Math.round(col)) * 4;
        expect(Array.from(after.low.subarray(o, o + 4))).toEqual(Array.from(before.low.subarray(o, o + 4)));
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(100);
  });

  it('shows the coarse forecast when the request fails', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 429 }));
    const store = new CloudForecastStore();
    const cloudy = { ...makeGrid('b', ALPS_WEATHER_BBOX, { cloudLow: 40, cloud850: 40 }), times: [TIMES[1]] };
    expect((await store.ensureView(HERE, 11)).complete).toBe(false);
    expect(coverAt(store.getField(cloudy, TIMES[1]), ...HERE)).toBeCloseTo(0.4, 2);
  });
});
