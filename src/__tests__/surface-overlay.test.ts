import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALPS_WEATHER_BBOX } from '../config/alps';
import { groundTempToRgba, precipSkyToRgba, windSpeedToRgba, type Rgba } from '../config/scales';
import { lngLatToTilePixel, tileYToLat, type DemTile } from '../data/dem';
import { createMemoryOfflineAdapter, setTestMemoryStore } from '../data/offline-store';
import { openMeteoWaitMs, recordOpenMeteoCalls, resetOpenMeteoBudget } from '../data/open-meteo-budget';
import {
  loadTerrainWindow,
  renderSurfaceTile,
  windTerrainFactor,
  type SurfaceTile,
} from '../data/surface-tile';
import {
  FINEST_LEVEL,
  LATTICE_COLS,
  LATTICE_ROWS,
  latticeToLngLat,
  levelForView,
  levelSpacingKm,
  nodesForView,
  OVERVIEW_LEVEL,
  parseSurfaceNode,
  SurfaceWeatherStore,
  type SurfaceLayerId,
} from '../data/surface-weather';
import { buildLegendMarkup } from '../ui/bottom-bar';

const TIME = '2026-12-31T12:00';
const SPOT = { lng: 11.4, lat: 47.3 };
type Bbox = [number, number, number, number];
const around = (d: number): Bbox => [SPOT.lng - d, SPOT.lat - d * 0.7, SPOT.lng + d, SPOT.lat + d * 0.7];

/** Synthetic weather: smooth in space, reported the way Open-Meteo reports it. */
const seaLevelTemp = (lng: number, lat: number) => 8 + Math.sin(lng * 3) * 2 + Math.cos(lat * 5);
const precip = (lng: number, lat: number) => Math.max(0, 2 + 2 * Math.sin(lng * 4) * Math.cos(lat * 4));
const wind = (lng: number, lat: number) => 30 + 12 * Math.sin(lng * 2 + lat * 3);
/** Synthetic terrain: ridges about 8 km apart between 1000 m and 3000 m. */
const terrain = (lng: number, lat: number) =>
  2000 + 700 * Math.sin(lng * 60) + 300 * Math.sin(lat * 90 + lng * 25);

function rawPoint(lng: number, lat: number) {
  const elevation = terrain(lng, lat);
  const t = seaLevelTemp(lng, lat) - 0.0065 * elevation;
  return {
    latitude: lat,
    longitude: lng,
    elevation,
    hourly: {
      time: ['2026-12-31T11:00', TIME],
      temperature_2m: [0, t] as Array<number | null>,
      precipitation: [0, precip(lng, lat)] as Array<number | null>,
      wind_speed_10m: [0, wind(lng, lat)] as Array<number | null>,
      wind_direction_10m: [0, 270] as Array<number | null>,
      cloud_cover: [0, 100] as Array<number | null>,
      snowfall: [0, 0] as Array<number | null>,
      weather_code: [0, 63] as Array<number | null>,
      cape: [0, 0] as Array<number | null>,
    },
  };
}

function addLevel(store: SurfaceWeatherStore, bbox: Bbox, level: number) {
  for (const p of nodesForView(bbox, level)) {
    const { lng, lat } = latticeToLngLat(p.x, p.y);
    store.putNode(p.x, p.y, parseSurfaceNode(rawPoint(lng, lat), Date.now())!);
  }
}

const demRequests: string[] = [];
function demTile(z: number, x: number, y: number, size = 512): DemTile {
  demRequests.push(`${z}/${x}/${y}`);
  const elevations = new Float32Array(size * size);
  for (let j = 0; j < size; j++) {
    const lat = tileYToLat(y + (j + 0.5) / size, z);
    for (let i = 0; i < size; i++) {
      elevations[j * size + i] = terrain(((x + (i + 0.5) / size) / 2 ** z) * 360 - 180, lat);
    }
  }
  return { z, x, y, size, elevations };
}
const loadDem = async (z: number, x: number, y: number) => demTile(z, x, y);

async function render(
  store: SurfaceWeatherStore,
  layer: SurfaceLayerId,
  z: number,
  at = SPOT
): Promise<{ tile: SurfaceTile; value: number; rgba: number[]; px: number; py: number }> {
  const { x, y, px, py } = lngLatToTilePixel(at.lng, at.lat, z, 256);
  const window = await loadTerrainWindow(layer, z, x, y, loadDem);
  const tile = renderSurfaceTile({ layer, z, x, y, time: TIME, store, terrain: window });
  const p = py * 256 + px;
  return { tile, value: tile.values[p], rgba: Array.from(tile.rgba.slice(p * 4, p * 4 + 4)), px, py };
}

const spread = (v: Float32Array) => {
  let lo = Infinity;
  let hi = -Infinity;
  for (const x of v) {
    if (x < lo) lo = x;
    if (x > hi) hi = x;
  }
  return hi - lo;
};

let store: SurfaceWeatherStore;
beforeEach(() => {
  setTestMemoryStore(createMemoryOfflineAdapter());
  resetOpenMeteoBudget();
  store = new SurfaceWeatherStore();
  addLevel(store, ALPS_WEATHER_BBOX, OVERVIEW_LEVEL);
});
afterEach(() => {
  setTestMemoryStore(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Overlays stay the same while zooming', () => {
  it('keeps every coarse forecast point as a point of all finer levels', () => {
    for (let level = OVERVIEW_LEVEL; level < FINEST_LEVEL; level++) {
      const finer = new Set(nodesForView(around(0.5), level + 1).map((p) => `${p.x}/${p.y}`));
      const inner = nodesForView(around(0.4), level).filter((p) => {
        const { lng, lat } = latticeToLngLat(p.x, p.y);
        const [w, s, e, n] = around(0.4);
        return lng >= w && lng <= e && lat >= s && lat <= n;
      });
      for (const p of inner) expect(finer.has(`${p.x}/${p.y}`)).toBe(true);
    }
  });

  it('never changes the value at a loaded point when finer data arrives around it', () => {
    addLevel(store, around(0.3), 4);
    const points = nodesForView(around(0.1), 4).map((p) => latticeToLngLat(p.x, p.y));
    const read = () =>
      (['temp', 'precip', 'wind'] as const).flatMap((l) =>
        points.map((p) => store.sample(l, p.lng, p.lat, TIME)!.value)
      );
    const before = read();
    addLevel(store, around(0.15), 6);
    addLevel(store, around(0.1), 7);
    read().forEach((v, i) => expect(v).toBeCloseTo(before[i], 2));
  });

  it('does not lose loaded detail when the map zooms out and back in', async () => {
    addLevel(store, around(0.12), 7);
    const first = (await render(store, 'temp', 14)).tile;
    // Zooming out loads a wider, coarser set on top of the same store
    addLevel(store, around(1.2), 3);
    addLevel(store, around(0.4), 5);
    const again = (await render(store, 'temp', 14)).tile;
    expect(Array.from(again.values)).toEqual(Array.from(first.values));
    expect(store.sample('temp', SPOT.lng, SPOT.lat, TIME)!.level).toBe(FINEST_LEVEL);
  });

  it('shows the same value and nearly the same color at one spot from zoom 11 to 15', async () => {
    addLevel(store, around(0.12), 7);
    for (const [layer, tolerance] of [['temp', 0.7], ['precip', 0.05], ['wind', 3]] as const) {
      const ref = await render(store, layer, 15);
      for (const z of [11, 12, 13, 14]) {
        const got = await render(store, layer, z);
        expect(Math.abs(got.value - ref.value), `${layer} z${z}`).toBeLessThan(tolerance);
        for (let c = 0; c < 4; c++) {
          expect(Math.abs(got.rgba[c] - ref.rgba[c]), `${layer} z${z} color`).toBeLessThan(45);
        }
      }
    }
  });

  it('averages to the same picture at low zoom as at high zoom', async () => {
    addLevel(store, around(0.3), 6);
    const parent = lngLatToTilePixel(SPOT.lng, SPOT.lat, 10, 256);
    for (const layer of ['temp', 'precip', 'wind'] as const) {
      const mean = async (z: number) => {
        const f = 2 ** (z - 10);
        let sum = 0;
        for (let j = 0; j < f; j++) {
          for (let i = 0; i < f; i++) {
            const [x, y] = [parent.x * f + i, parent.y * f + j];
            const t = await loadTerrainWindow(layer, z, x, y, loadDem);
            const tile = renderSurfaceTile({ layer, z, x, y, time: TIME, store, terrain: t });
            sum += tile.values.reduce((a, v) => a + v, 0) / tile.values.length;
          }
        }
        return sum / (f * f);
      };
      const [low, high] = [await mean(10), await mean(12)];
      expect(Math.abs(low - high), layer).toBeLessThan(0.03 * Math.max(5, Math.abs(high)));
    }
  }, 20_000);

  it('fades into the wider forecast where detail ends, without a visible edge', () => {
    // Detail that disagrees with the overview, so an edge would show
    for (const p of nodesForView(around(0.1), 6)) {
      const { lng, lat } = latticeToLngLat(p.x, p.y);
      const raw = rawPoint(lng, lat);
      raw.hourly.precipitation[1] = 12;
      store.putNode(p.x, p.y, parseSurfaceNode(raw, Date.now())!);
    }
    let previous: number | null = null;
    let largestStep = 0;
    for (let lng = 11.0; lng < 11.8; lng += 0.0005) {
      const { value } = store.sample('precip', lng, SPOT.lat, TIME)!;
      if (previous !== null) largestStep = Math.max(largestStep, Math.abs(value - previous));
      previous = value;
    }
    expect(largestStep).toBeLessThan(0.6);
  });

  it('continues across tile edges', async () => {
    addLevel(store, around(0.12), 7);
    const { x, y } = lngLatToTilePixel(SPOT.lng, SPOT.lat, 13, 256);
    for (const layer of ['temp', 'precip', 'wind'] as const) {
      const [a, b] = await Promise.all(
        [x, x + 1].map(async (tx) => {
          const t = await loadTerrainWindow(layer, 13, tx, y, loadDem);
          return renderSurfaceTile({ layer, z: 13, x: tx, y, time: TIME, store, terrain: t }).values;
        })
      );
      for (let row = 0; row < 256; row += 16) {
        const inside = Math.abs(a[row * 256 + 255] - a[row * 256 + 254]);
        const across = Math.abs(b[row * 256] - a[row * 256 + 255]);
        expect(across, `${layer} row ${row}`).toBeLessThan(inside * 2 + 0.15);
      }
    }
  });
});

describe('Overlay resolution', () => {
  it('uses forecast points about 1 to 2 km apart when zoomed in on a mountain', () => {
    expect(levelSpacingKm(FINEST_LEVEL)).toBeLessThan(1);
    // Typical desktop views at map zoom 13 and 12
    expect(levelSpacingKm(levelForView(around(0.052)))).toBeLessThan(1);
    expect(levelSpacingKm(levelForView(around(0.1)))).toBeLessThan(2);
    expect(LATTICE_COLS % 2 ** FINEST_LEVEL).toBe(0);
    expect(LATTICE_ROWS % 2 ** FINEST_LEVEL).toBe(0);
  });

  it('resolves temperature per terrain pixel and draws on terrain of matching detail', async () => {
    addLevel(store, around(0.12), 7);
    demRequests.length = 0;
    const { tile } = await render(store, 'temp', 15);
    expect(demRequests.every((r) => r.startsWith('14/'))).toBe(true);
    // Neighbouring pixels (~3 m) differ; a stretched low-resolution image would repeat them
    let repeats = 0;
    for (let i = 1; i < 256; i++) if (tile.values[i] === tile.values[i - 1]) repeats++;
    expect(repeats).toBeLessThan(30);
  });

  it('separates valley from summit clearly in value and color', async () => {
    addLevel(store, around(0.2), 6);
    const { tile } = await render(store, 'temp', 11);
    expect(spread(tile.values)).toBeGreaterThan(8);
    const colors = new Set<number>();
    for (let i = 0; i < tile.rgba.length; i += 4) {
      colors.add((tile.rgba[i] << 16) | (tile.rgba[i + 1] << 8) | tile.rgba[i + 2]);
    }
    expect(colors.size).toBeGreaterThan(100);
  });

  it('tells windward from lee faces, and leaves flat ground at the plain forecast', () => {
    const size = 32;
    const halo = 16;
    const width = size + 2 * halo;
    const make = (fn: (px: number) => number) => ({
      size,
      halo,
      metersPerPixel: 10,
      elevations: Float32Array.from({ length: width * width }, (_, i) => fn((i % width) - halo)),
    });
    // North-south ridge at column 16 with 35 degree sides
    const ridge = make((px) => 2500 - Math.abs(px - 16) * 7);
    const west = windTerrainFactor(ridge, 0, 16, 270);
    const east = windTerrainFactor(ridge, 31, 16, 270);
    expect(west).toBeGreaterThan(1.1);
    expect(east).toBeLessThan(0.9);
    expect(windTerrainFactor(ridge, 0, 16, 90)).toBeLessThan(0.9);
    expect(windTerrainFactor(ridge, 16, 16, 270)).toBeGreaterThan(1.1);
    expect(windTerrainFactor(make(() => 1200), 16, 16, 270)).toBe(1);
  });

  it('falls back to coarser terrain when a zoom is missing offline, and fails without any', async () => {
    const { x, y } = lngLatToTilePixel(SPOT.lng, SPOT.lat, 15, 256);
    const partial = await loadTerrainWindow('temp', 15, x, y, async (z, tx, ty) => {
      if (z > 12) throw new Error('Offline');
      return demTile(z, tx, ty);
    });
    const full = await loadTerrainWindow('temp', 15, x, y, loadDem);
    expect(Math.abs(partial!.elevations[128 * 256 + 128] - full!.elevations[128 * 256 + 128])).toBeLessThan(15);
    await expect(
      loadTerrainWindow('temp', 15, x, y, async () => {
        throw new Error('Offline');
      })
    ).rejects.toThrow('Offline');
  });
});

describe('Overlay colors carry information', () => {
  const rain = (mmh: number) => precipSkyToRgba({ mmh, cloudPct: 80, snowMmh: 0, lightning: 0 });
  const distance = (a: Rgba, b: Rgba) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

  it('makes everyday differences visible', () => {
    // 5 °C is about 770 m of altitude; a winter day needs as much contrast as a summer day
    for (let t = -30; t <= 20; t += 1) {
      expect(distance(groundTempToRgba(t), groundTempToRgba(t + 5)), `${t} °C`).toBeGreaterThan(50);
    }
    expect(distance(groundTempToRgba(-2), groundTempToRgba(2))).toBeGreaterThan(90);
    expect(distance(windSpeedToRgba(5), windSpeedToRgba(20))).toBeGreaterThan(90);
    expect(distance(windSpeedToRgba(20), windSpeedToRgba(40))).toBeGreaterThan(90);
    expect(distance(rain(0), rain(0.5))).toBeGreaterThan(90);
    expect(distance(rain(0.5), rain(2.5))).toBeGreaterThan(90);
  });

  it('never fades to near invisible, even when it is dry or calm', () => {
    for (const c of [rain(0), windSpeedToRgba(0), groundTempToRgba(0)]) {
      expect(c[3]).toBeGreaterThanOrEqual(140);
    }
  });

  it('shows the lowest and highest value in view in the legend', () => {
    expect(buildLegendMarkup(['temp'], { temp: { min: -9.4, max: 5.6 } })).toContain('In view: −9 to 6 °C');
    expect(buildLegendMarkup(['precip'], { precip: { min: 0, max: 0.04 } })).toContain('In view: 0.0 mm/h');
  });
});

describe('Precipitation layer reads the raw forecast', () => {
  const HOURLY_AT: Record<string, Record<string, number | null>> = {
    sun: { precipitation: 0, cloud_cover: 5, snowfall: 0, weather_code: 0, cape: 0 },
    cloud: { precipitation: 0, cloud_cover: 100, snowfall: 0, weather_code: 3, cape: 0 },
    'dry, unstable air': { precipitation: 0, cloud_cover: 100, snowfall: 0, weather_code: 3, cape: 1500 },
    rain: { precipitation: 2.5, cloud_cover: 100, snowfall: 0, weather_code: 63, cape: 100 },
    // 1.75 cm of snow is 2.5 mm of water
    snow: { precipitation: 2.5, cloud_cover: 100, snowfall: 1.75, weather_code: 73, cape: 0 },
    'mostly rain': { precipitation: 2.5, cloud_cover: 100, snowfall: 0.35, weather_code: 63, cape: 0 },
    thunderstorm: { precipitation: 2.5, cloud_cover: 100, snowfall: 0, weather_code: 95, cape: 200 },
    'rain in unstable air': { precipitation: 2.5, cloud_cover: 100, snowfall: 0, weather_code: 63, cape: 900 },
    'unknown sky': { precipitation: 0, cloud_cover: null, snowfall: 0, weather_code: 0, cape: 0 },
  };
  const colorOf = async (name: string) => {
    const s = new SurfaceWeatherStore();
    for (const p of nodesForView(around(0.1), 7)) {
      const { lng, lat } = latticeToLngLat(p.x, p.y);
      const raw = rawPoint(lng, lat);
      for (const [key, value] of Object.entries(HOURLY_AT[name])) {
        (raw.hourly as Record<string, unknown[]>)[key] = [0, value];
      }
      s.putNode(p.x, p.y, parseSurfaceNode(raw, Date.now())!);
    }
    return (await render(s, 'precip', 13)).rgba;
  };

  it('draws each kind of weather in its own legend color', async () => {
    const at = (v: object) => precipSkyToRgba({ mmh: 2.5, cloudPct: 100, snowMmh: 0, lightning: 0, ...v });
    expect(await colorOf('sun')).toEqual(at({ mmh: 0, cloudPct: 5 }));
    expect(await colorOf('cloud')).toEqual(at({ mmh: 0 }));
    expect(await colorOf('dry, unstable air')).toEqual(at({ mmh: 0 }));
    expect(await colorOf('rain')).toEqual(at({}));
    expect(await colorOf('mostly rain')).toEqual(at({}));
    expect(await colorOf('snow')).toEqual(at({ snowMmh: 2.5 }));
    expect(await colorOf('thunderstorm')).toEqual(at({ lightning: 1 }));
    expect(await colorOf('rain in unstable air')).toEqual(at({ lightning: 1 }));
    expect((await colorOf('unknown sky'))[3]).toBe(0);
  });
});

describe('Forecast loading', () => {
  const online = (handler: (n: number) => Response | Promise<Response>) => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      return handler(url.searchParams.get('latitude')!.split(',').length);
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };
  const answer = (n: number) =>
    new Response(JSON.stringify(Array.from({ length: n }, () => rawPoint(SPOT.lng, SPOT.lat))));

  it('requests only points it does not hold yet', async () => {
    const fetchMock = online(answer);
    const fresh = new SurfaceWeatherStore();
    const center: [number, number] = [SPOT.lng, SPOT.lat];
    expect((await fresh.ensureView(around(0.06), center, 12.5)).complete).toBe(true);
    const calls = fetchMock.mock.calls.length;
    await fresh.ensureView(around(0.06), center, 12.5);
    expect(fetchMock.mock.calls.length).toBe(calls);
    // Once the request limit allows, the rest of the Alps follows, so that a view
    // elsewhere already has a coarse forecast to show while its detail loads
    resetOpenMeteoBudget();
    await fresh.ensureView(around(0.06), center, 12.5);
    expect(fresh.sample('temp', 6.9, 45.9, TIME)).not.toBeNull();
  });

  it('keeps showing loaded values when the request limit is hit, then resumes', async () => {
    addLevel(store, around(0.1), 6);
    const before = store.sample('temp', SPOT.lng, SPOT.lat, TIME)!.value;
    const fetchMock = online(() => new Response('slow down', { status: 429 }));
    const far: Bbox = [7.6, 45.9, 7.8, 46.1];
    const res = await store.ensureView(far, [7.7, 46], 12);
    expect(res.complete).toBe(false);
    expect(res.retryInMs).toBeGreaterThan(50_000);
    expect(store.sample('temp', SPOT.lng, SPOT.lat, TIME)!.value).toBe(before);

    const calls = fetchMock.mock.calls.length;
    await store.ensureView(far, [7.7, 46], 12);
    expect(fetchMock.mock.calls.length).toBe(calls);
  });

  it('stays within the free per-minute limit', () => {
    recordOpenMeteoCalls(500, 1000);
    expect(openMeteoWaitMs(50, 2000)).toBe(0);
    expect(openMeteoWaitMs(100, 2000)).toBe(59_000);
    expect(openMeteoWaitMs(100, 61_001)).toBe(0);
  });

  it('draws nothing instead of zero where the forecast has no value or no such hour', () => {
    const p = nodesForView(ALPS_WEATHER_BBOX, OVERVIEW_LEVEL)[60];
    const { lng, lat } = latticeToLngLat(p.x, p.y);
    const raw = rawPoint(lng, lat);
    raw.hourly.precipitation[1] = null;
    store.putNode(p.x, p.y, parseSurfaceNode(raw, Date.now() + 1)!);
    expect(store.sample('precip', lng, lat, TIME)).toBeNull();
    expect(store.sample('wind', lng, lat, TIME)).not.toBeNull();
    expect(store.sample('wind', lng, lat, '2027-02-01T12:00')).toBeNull();
  });

  it('restores downloaded forecasts offline', async () => {
    online(answer);
    const first = new SurfaceWeatherStore();
    expect(await first.prefetchPack(around(0.05), 'tour-1')).toBe(true);
    vi.stubGlobal('navigator', { onLine: false });
    const second = new SurfaceWeatherStore();
    await second.ensureView(around(0.05), [SPOT.lng, SPOT.lat], 13);
    expect(second.sample('temp', SPOT.lng, SPOT.lat, TIME)).not.toBeNull();
  });
});
