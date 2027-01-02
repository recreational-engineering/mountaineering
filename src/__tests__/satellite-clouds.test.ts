import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FIELD_COLS, FIELD_ROWS, type CloudField } from '../data/cloud-field';
import { createMemoryOfflineAdapter, setTestMemoryStore } from '../data/offline-store';
import { FADE_MS, heightOfColor, observedField, pictureOf, SatelliteClouds, TopLayer } from '../data/satellite-clouds';
import { setDeviceOnlineForTest } from '../platform/ios';
import { sliderTimeToUtc } from '../data/sun';
import { observedLabel, observedTrackCss } from '../ui/bottom-bar';

const POINTS = FIELD_COLS * FIELD_ROWS;
const DATE = '2027-01-02';
/** 12:30 in the Alps. */
const NEWEST = Date.parse('2027-01-02T11:30:00Z');
const CLOUD = [255, 255, 255, 255];
const LAND = [0, 192, 0, 255];
const NOTHING = [0, 0, 0, 0];
/** Colors of the height layer for about 1500, 3000 and 9000 m. */
const TOP_1500 = [113, 41, 26, 255];
const TOP_3000 = [134, 0, 211, 255];
const TOP_9000 = [139, 227, 0, 255];

const image = (at: (col: number, row: number) => number[]) =>
  Uint8Array.from({ length: POINTS * 4 }, (_, i) => at((i >> 2) % FIELD_COLS, Math.floor((i >> 2) / FIELD_COLS))[i & 3]);

/** The same everywhere: cover of both layers and above 4000 m, with their altitudes in km. */
function forecast(low: number, mid: number, above: number): CloudField {
  const field = { low: new Float32Array(POINTS * 4), mid: new Float32Array(POINTS * 4) };
  for (let i = 0; i < POINTS; i++) {
    field.low.set([low, 1, 1.5, above], i * 4);
    field.mid.set([mid, 2.5, 3.2, 0], i * 4);
  }
  return field;
}

const covers = (f: CloudField, col = 100, row = 80) => {
  const o = (row * FIELD_COLS + col) * 4;
  return [f.low[o], f.mid[o], f.low[o + 3]].map((v) => Math.round(v * 100) / 100);
};

const everywhere = (mask: number[], height: number[]) => pictureOf(image(() => mask), image(() => height));

beforeEach(() => {
  setTestMemoryStore(createMemoryOfflineAdapter());
  vi.useFakeTimers({ toFake: ['Date'], now: NEWEST + 25 * 60_000 });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  setTestMemoryStore(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('pictures', () => {
  it('reads the height from the colors of the legend', () => {
    expect(heightOfColor(4, 1, 253)).toBeCloseTo(3970, -2);
    expect(heightOfColor(190, 1, 189)).toBeCloseTo(2550, -2);
    expect(heightOfColor(139, 227, 0)).toBeGreaterThan(8000);
    expect(heightOfColor(238, 26, 26)).toBeGreaterThan(12_000);
    expect(heightOfColor(83, 37, 0)).toBeLessThan(1500);
  });

  it('puts the north of the image in the north of the field', () => {
    const p = pictureOf(image((_, row) => (row < 40 ? CLOUD : LAND)), null);
    expect(p[(FIELD_ROWS - 1) * FIELD_COLS + 5] >> 2).toBe(63);
    expect(p[5] >> 2).toBe(0);
  });

  it('refuses a picture with a gap, which would look like a clear sky', () => {
    expect(() => pictureOf(image((col) => (col === 9 ? NOTHING : LAND)), null)).toThrow(/gap/);
  });
});

describe('observed clouds', () => {
  it('has no cloud where the satellite saw none', () => {
    expect(covers(observedField(forecast(1, 1, 1), everywhere(LAND, NOTHING)))).toEqual([0, 0, 0]);
  });

  it('has a cloud at the seen height where none was forecast', () => {
    const none = forecast(0, 0, 0);
    expect(covers(observedField(none, everywhere(CLOUD, TOP_1500)))).toEqual([1, 0, 0]);
    expect(covers(observedField(none, everywhere(CLOUD, TOP_3000)))).toEqual([0, 1, 0]);
    expect(covers(observedField(none, everywhere(CLOUD, TOP_9000)))).toEqual([0, 0, 1]);
    expect(everywhere(CLOUD, NOTHING)[0] & 3).toBe(TopLayer.Unknown);
    expect(covers(observedField(none, everywhere(CLOUD, NOTHING)))).toEqual([1, 0, 0]);
  });

  it('keeps forecast cloud below the top, where the satellite cannot look, and none above it', () => {
    expect(covers(observedField(forecast(0.6, 0.5, 0.9), everywhere(CLOUD, TOP_3000)))).toEqual([0.6, 1, 0]);
  });
});

describe('SatelliteClouds', () => {
  const newClouds = (fail: (time: string) => boolean = () => false, newest = NEWEST) => {
    const asked: string[] = [];
    const store = new SatelliteClouds(
      async () => newest,
      async (layer, time) => {
        if (layer.endsWith(':clm')) asked.push(time);
        if (fail(time)) throw new Error('HTTP 502');
        return image(() => (layer.endsWith(':clm') ? LAND : NOTHING));
      }
    );
    return { store, asked };
  };
  const cloudy = forecast(1, 1, 1);
  const at = (store: SatelliteClouds, hour: number, date = DATE) =>
    covers(store.apply(cloudy, `${date}T${String(hour).padStart(2, '0')}`))[0];

  it('shows the picture of each past hour in local time, then turns into the forecast within 3 hours', async () => {
    const { store, asked } = newClouds();
    await store.load([DATE], 12);
    // 0:00 to 12:00 in the Alps, and the newest picture itself
    expect([...asked].sort()).toEqual(
      [...Array.from({ length: 13 }, (_, h) => new Date(sliderTimeToUtc(DATE, h)).toISOString().slice(0, 19) + 'Z'), '2027-01-02T11:30:00Z'].sort()
    );
    expect([0, 6, 12].map((h) => at(store, h))).toEqual([0, 0, 0]);
    expect(at(store, 13)).toBeCloseTo(0.5 / 3, 1);
    expect(at(store, 14)).toBeCloseTo(1.5 / 3, 1);
    expect(store.apply(cloudy, `${DATE}T16`)).toBe(cloudy);
    expect(store.apply(cloudy, '2027-01-03T12')).toBe(cloudy);
    expect(FADE_MS).toBe(3 * 3_600_000);
  });

  it('tells the time slider where the satellite ends and where its newest picture is', async () => {
    const { store } = newClouds((time) => time.startsWith('2027-01-02T08'));
    expect(store.dayOf(DATE)).toEqual({ weights: Array(24).fill(0), newestHour: null });
    await store.load([DATE], 12);
    const today = store.dayOf(DATE);
    expect(today.newestHour).toBe(12.5);
    // The picture of 9:00 is missing, so that hour is forecast
    expect([8, 9, 10, 12].map((h) => today.weights[h])).toEqual([1, 0, 1, 1]);
    expect(today.weights[13]).toBeCloseTo(2.5 / 3);
    expect(today.weights[15]).toBeCloseTo(0.5 / 3);
    expect(today.weights.slice(16)).toEqual(Array(8).fill(0));
    expect(observedLabel(today, 'Satellite')).toBe('Satellite 12:30');
    expect(observedTrackCss(today)).toContain('0.83) 56.52%, rgba(var(--observed-rgb), 0.5) 60.87%');

    const tomorrow = store.dayOf('2027-01-03');
    expect(tomorrow).toEqual({ weights: Array(24).fill(0), newestHour: null });
    expect(observedLabel(tomorrow, 'Satellite')).toBe('');
    expect(observedLabel({ weights: Array(24).fill(1), newestHour: null }, 'Satellite')).toBe('Satellite');
    // The slider ends at 23:00, a later picture stays on its edge
    expect(observedTrackCss({ weights: Array(24).fill(1), newestHour: 23.75 })).toContain(' 100% 0 / 1px');
  });

  it('returns the same clouds until something new arrives, and asks for nothing twice', async () => {
    const { store, asked } = newClouds();
    await store.load([DATE]);
    const [field, version, count] = [store.apply(cloudy, `${DATE}T09`), store.getVersion(), asked.length];
    await store.load([DATE]);
    expect(store.apply(cloudy, `${DATE}T09`)).toBe(field);
    expect(store.getVersion()).toBe(version);
    expect(asked.length).toBe(count);
  });

  it('keeps the forecast for an hour without a picture, and everywhere when the service is down', async () => {
    const gap = newClouds((time) => time.startsWith('2027-01-02T08'));
    await gap.store.load([DATE]);
    expect(at(gap.store, 9)).toBe(1);
    expect(at(gap.store, 10)).toBe(0);

    setTestMemoryStore(createMemoryOfflineAdapter());
    const down = newClouds(() => true);
    await down.store.load([DATE]);
    await down.store.load([DATE]);
    expect(down.store.apply(cloudy, `${DATE}T09`)).toBe(cloudy);
    expect(down.asked.length).toBe(1);
  });

  it('asks for nothing on days ahead', async () => {
    const { store, asked } = newClouds();
    await store.load(['2027-01-04']);
    expect(asked).toEqual([]);
  });

  it('still has the pictures after a restart without a connection', async () => {
    await newClouds().store.load([DATE]);
    setDeviceOnlineForTest(false);
    const { store, asked } = newClouds();
    await store.load([DATE]);
    expect(at(store, 9)).toBe(0);
    expect(asked).toEqual([]);
    setDeviceOnlineForTest(null);
  });
});
