import type { Map as MapLibreMap } from 'maplibre-gl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ALPS_WEATHER_BBOX } from '../config/alps';
import { tileYToLat, type DemTile } from '../data/dem';
import { buildSurfaceDay, hourOfDay, loadTerrainWindow, surfaceRange, surfaceValueAt } from '../data/surface-tile';
import {
  latticeToLngLat,
  nodesForView,
  OVERVIEW_LEVEL,
  parseSurfaceNode,
  SURFACE_LAYERS,
  SurfaceWeatherStore,
} from '../data/surface-weather';
import { dayTexels, SurfaceGroundLayer } from '../map/surface-ground-layer';
import type { WeatherGrid, WeatherGridPoint } from '../types';
import { tileAt } from './cloud-fixtures';
import { fakeGl } from './fake-gl';

const DATE = '2026-12-31';
const SPOT = { lng: 11.4, lat: 47.27 };
type Bbox = [number, number, number, number];
const around = (d: number): Bbox => [SPOT.lng - d, SPOT.lat - d, SPOT.lng + d, SPOT.lat + d];
/** Two days, so that the last hour of the first leads into the next day. */
const TIMES = Array.from({ length: 48 }, (_, h) =>
  new Date(Date.parse(`${DATE}T00:00Z`) + h * 3_600_000).toISOString().slice(0, 16)
);

function addPoints(store: SurfaceWeatherStore, bbox: Bbox, level: number, change = 0) {
  for (const { x, y } of nodesForView(bbox, level)) {
    const { lng, lat } = latticeToLngLat(x, y);
    const series = (base: number, swing: number) =>
      TIMES.map((_, h) => base + swing * Math.sin(h * 0.7 + lng * 3 + lat * 5) + change);
    const raw = {
      elevation: 1500 + 400 * Math.sin(lng * 9),
      hourly: {
        time: TIMES,
        temperature_2m: series(0, 6),
        soil_temperature_0cm: series(-2, 8),
        precipitation: series(3, 3).map((v) => Math.max(0, v)),
        wind_speed_10m: series(30, 25).map((v) => Math.max(0, v)),
        wind_direction_10m: series(180, 170).map((v) => (v + 360) % 360),
      },
    };
    store.putNode(x, y, parseSurfaceNode(raw, Date.now() + change)!);
  }
}

const height = (lng: number, lat: number) => 2000 + 700 * Math.sin(lng * 60) + 300 * Math.sin(lat * 90);
const loadDem = vi.fn(async (z: number, x: number, y: number): Promise<DemTile> => {
  const size = 64;
  const elevations = Float32Array.from({ length: size * size }, (_, i) =>
    height(((x + ((i % size) + 0.5) / size) / 2 ** z) * 360 - 180, tileYToLat(y + (Math.floor(i / size) + 0.5) / size, z))
  );
  return { z, x, y, size, elevations };
});

let store: SurfaceWeatherStore;
beforeEach(() => {
  loadDem.mockClear();
  store = new SurfaceWeatherStore();
  addPoints(store, ALPS_WEATHER_BBOX, OVERVIEW_LEVEL);
  addPoints(store, around(0.2), 5);
  const snow = (base: number) => Float32Array.from(TIMES, (_, h) => base + 25 * Math.sin(h * 0.7));
  const point = { snowDepthCm: snow(120), snowQuality: snow(50), freshSnow24hCm: snow(30), freshSnow72hCm: snow(60) } as WeatherGridPoint;
  store.setGrid({ bbox: ALPS_WEATHER_BBOX, cols: 2, rows: 2, times: TIMES, points: [point, point, point, point] } as WeatherGrid);
});

describe('a day of forecast', () => {
  const places = [0, 0.05, 0.13, 0.19, 0.24, 0.4, 1.7].map((d) => [SPOT.lng + d, SPOT.lat - d * 0.6]);

  it('equals the forecast of each hour, inside detailed areas, at their edge and outside', () => {
    for (const layer of SURFACE_LAYERS) {
      const day = store.daySampler(layer, DATE);
      for (const [lng, lat] of places) {
        const values = day.values(lng, lat);
        for (let h = 0; h < 24; h++) {
          const time = `${DATE}T${String(h).padStart(2, '0')}:00`;
          expect(values[h], `${layer} ${lng} ${h}`).toBeCloseTo(store.sample(layer, lng, lat, time)!.value, 3);
        }
        expect(values[24]).toBeCloseTo(store.sample(layer, lng, lat, '2027-01-01T00:00')!.value, 3);
      }
    }
  });

  it('keeps the wind direction, also between two hours', () => {
    const day = store.daySampler('wind', DATE);
    for (const [lng, lat] of places) {
      const from = day.windFrom(lng, lat);
      for (const [h, minutes] of [[0, 0], [7, 0], [13, 30], [22, 15]]) {
        const t = minutes / 60;
        const part = (k: number) => from[h * 2 + k] * (1 - t) + from[h * 2 + 2 + k] * t;
        const deg = ((Math.atan2(part(0), part(1)) * 180) / Math.PI + 360) % 360;
        const time = `${DATE}T${String(h).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
        expect(Math.abs(((deg - store.sampleWindFromDeg(lng, lat, time)! + 540) % 360) - 180)).toBeLessThan(0.05);
      }
    }
  });

  it('has no value where the forecast has none', () => {
    expect(store.daySampler('temp', DATE).values(-30, 47).every(Number.isNaN)).toBe(true);
    expect(store.daySampler('temp', '2027-03-01').values(SPOT.lng, SPOT.lat).every(Number.isNaN)).toBe(true);
    const { x, y, z } = tileAt(SPOT.lng, SPOT.lat, 12);
    const day = buildSurfaceDay({ layer: 'wind', z, x, y, date: '2027-03-01', store });
    const texels = dayTexels(day);
    expect(texels.some(Number.isNaN)).toBe(false);
    expect(texels[0]).toBeLessThan(-9000);
  });
});

describe('moving through the day', () => {
  it.each(SURFACE_LAYERS)('changes %s smoothly and passes exactly through every hour', async (layer) => {
    const { x, y, z } = tileAt(SPOT.lng, SPOT.lat, 12);
    const day = buildSurfaceDay({ layer, z, x, y, date: DATE, store });
    const terrain = await loadTerrainWindow(layer, z, x, y, loadDem);
    const at = (time: string) => surfaceValueAt(day, terrain, hourOfDay(time), 100, 60);
    const [a, half, b] = [at(`${DATE}T09:00`), at(`${DATE}T09:30:00`), at(`${DATE}T10:00`)];
    expect(a).not.toBeCloseTo(b, 1);
    if (layer !== 'wind') expect(half).toBeCloseTo((a + b) / 2, 3);
    let largest = 0;
    for (let s = 0; s < 60; s++) {
      const time = (m: number) => `${DATE}T09:${String(m).padStart(2, '0')}`;
      const next = s === 59 ? b : at(time(s + 1));
      largest = Math.max(largest, Math.abs(next - at(time(s))));
    }
    expect(largest).toBeLessThan(Math.abs(b - a) / 10 + 0.5);
    // Into the next day
    expect(at(`${DATE}T23:30`)).not.toBeNaN();
  });

  it('finds the lowest and highest value of the picture for the legend', async () => {
    const { x, y, z } = tileAt(SPOT.lng, SPOT.lat, 12);
    const day = buildSurfaceDay({ layer: 'temp', z, x, y, date: DATE, store });
    const terrain = await loadTerrainWindow('temp', z, x, y, loadDem);
    const every = surfaceRange(day, terrain, 9.5, 1);
    const quick = surfaceRange(day, terrain, 9.5);
    expect(Math.min(...quick.blockMin)).toBeCloseTo(Math.min(...every.blockMin), 0);
    expect(Math.max(...quick.blockMax)).toBeCloseTo(Math.max(...every.blockMax), 0);
  });
});

describe('surface overlay on the GPU', () => {
  function setup() {
    const { gl, calls } = fakeGl();
    const tiles = [tileAt(SPOT.lng, SPOT.lat, 12), tileAt(SPOT.lng, SPOT.lat, 11), tileAt(-60, 10, 9)];
    const map = {
      getCanvas: () => ({ addEventListener: vi.fn(), removeEventListener: vi.fn() }),
      getTerrain: () => ({}),
      triggerRepaint: vi.fn(),
      coveringTiles: () => tiles.map((canonical) => ({ canonical, wrap: 0 })),
    } as unknown as MapLibreMap;
    const turn = vi.fn(() => Promise.resolve());
    const layer = new SurfaceGroundLayer('wind', { store, loadDem, turn });
    layer.onAdd(map, gl);
    layer.setVisible(true);
    return { layer, map, gl, calls, turn };
  }

  it('loads once, then moves through the day without loading, computing or uploading', async () => {
    const { layer, gl, calls, turn } = setup();
    layer.setTime(DATE, 9);
    layer.prerender(gl);
    expect(calls.drawArrays).toBeUndefined();
    await layer.whenLoaded();
    layer.prerender(gl);
    expect(layer.whenLoaded()).toBeNull();
    expect(calls.drawArrays).toBe(2);
    expect(calls.texImage3D).toBe(2);

    const [terrainLoads, turns, uploads] = [loadDem.mock.calls.length, turn.mock.calls.length, calls.texImage2D];
    for (let i = 1; i <= 50; i++) {
      layer.setTime(DATE, 9 + i * 0.27);
      layer.prerender(gl);
    }
    expect(calls.drawArrays).toBe(102);
    expect(calls.texImage3D).toBe(2);
    expect(calls.texImage2D).toBe(uploads);
    expect(loadDem.mock.calls.length).toBe(terrainLoads);
    expect(turn.mock.calls.length).toBe(turns);
    // Moving the map at the same time draws nothing new
    layer.prerender(gl);
    expect(calls.drawArrays).toBe(102);
  });

  it('picks up a new forecast and another day, and keeps the picture until they are ready', async () => {
    const { layer, gl, calls } = setup();
    layer.setTime(DATE, 9);
    layer.prerender(gl);
    await layer.whenLoaded();
    layer.prerender(gl);
    const loads = loadDem.mock.calls.length;

    addPoints(store, around(0.1), 5, 1);
    layer.setTime(DATE, 9.5);
    layer.prerender(gl);
    expect(calls.drawArrays).toBe(4); // Still the forecast before, at the new time
    await layer.whenLoaded();
    layer.prerender(gl);
    expect(calls.drawArrays).toBe(6);

    layer.setTime('2027-01-01', 3);
    layer.prerender(gl);
    expect(calls.drawArrays).toBe(6);
    await layer.whenLoaded();
    layer.prerender(gl);
    expect(calls.drawArrays).toBe(8);
    expect(loadDem.mock.calls.length).toBe(loads);
  });

  it('gives the value range in view, and none for places out of view', async () => {
    const { layer, gl } = setup();
    layer.setTime(DATE, 9);
    layer.prerender(gl);
    await layer.whenLoaded();
    const range = layer.getRange(around(0.05))!;
    expect(range.min).toBeGreaterThanOrEqual(0);
    expect(range.max).toBeGreaterThan(range.min);
    expect(layer.getRange([5, 44, 5.1, 44.1])).toBeNull();
  });

  it('frees everything it created when it is hidden and removed', async () => {
    const { layer, map, gl, calls } = setup();
    layer.setTime(DATE, 9);
    layer.prerender(gl);
    await layer.whenLoaded();
    layer.prerender(gl);
    layer.setVisible(false);
    layer.onRemove(map, gl);
    expect(calls.deleteTexture).toBe(calls.createTexture);
    expect(calls.deleteProgram).toBe(calls.createProgram);
  });
});
