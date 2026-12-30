import { describe, expect, it, vi } from 'vitest';
import { ALPS_WEATHER_BBOX } from '../config/alps';
import { CLOUD_ABOVE_RED_RGBA, CLOUD_CLEAR_GREEN_RGBA, type Rgba } from '../config/scales';
import { FIELD_COLS, FIELD_ROWS, type CloudField } from '../data/cloud-field';
import { renderCloudTileRgba } from '../data/cloud-overlay';
import { lngLatToTilePixel, tileYToLat, type DemTile } from '../data/dem';
import {
  cloudPinValue,
  missingPinValue,
  precipPinValue,
  slabsPinValue,
  slopePinValue,
  snowPinValue,
  SurfacePoint,
} from '../data/pin-values';
import { loadTerrainWindow, renderSurfaceTile, SURFACE_MAX_ZOOM } from '../data/surface-tile';
import {
  latticeToLngLat,
  nodesForView,
  OVERVIEW_LEVEL,
  parseSurfaceNode,
  SURFACE_LAYERS,
  SurfaceWeatherStore,
} from '../data/surface-weather';
import { gridValueAt, renderWeatherTileRgba } from '../data/weather-protocol';
import type { PointInspection, SlabsBreakdown, WeatherGrid, WeatherGridPoint } from '../types';
import { buildInspectorMarkup } from '../ui/inspector-card';

const SPOT = { lng: 11.4, lat: 47.3 };
const DATE = '2026-12-31';
const css = (c: ArrayLike<number>) => `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
const terrain = (lng: number, lat: number) => 2000 + 700 * Math.sin(lng * 60) + 300 * Math.sin(lat * 90);

const loadDem = async (z: number, x: number, y: number): Promise<DemTile> => {
  const size = 512;
  const elevations = new Float32Array(size * size);
  for (let j = 0; j < size; j++) {
    const lat = tileYToLat(y + (j + 0.5) / size, z);
    for (let i = 0; i < size; i++) {
      elevations[j * size + i] = terrain(((x + (i + 0.5) / size) / 2 ** z) * 360 - 180, lat);
    }
  }
  return { z, x, y, size, elevations };
};

function makeStore(shift = 0) {
  const store = new SurfaceWeatherStore();
  for (const p of nodesForView(ALPS_WEATHER_BBOX, OVERVIEW_LEVEL)) {
    const { lng } = latticeToLngLat(p.x, p.y);
    const raw = {
      elevation: 1500,
      hourly: {
        time: [`${DATE}T11:00`, `${DATE}T12:00`],
        temperature_2m: [-9 + shift, -3 + shift],
        precipitation: [0, 3],
        wind_speed_10m: [20 + lng, 40 + lng],
        wind_direction_10m: [270, 270],
        cloud_cover: [10, 100],
        snowfall: [0, 0],
        weather_code: [0, 63],
        cape: [0, 0],
      },
    };
    store.putNode(p.x, p.y, parseSurfaceNode(raw, Date.now())!);
  }
  return store;
}

describe('Value of an overlay at the pin', () => {
  it.each(SURFACE_LAYERS)('%s has the number and color of the drawn pixel, also between hours', async (layer) => {
    const store = makeStore();
    const onChange = vi.fn();
    const point = new SurfacePoint(SPOT.lng, SPOT.lat, store, loadDem, onChange);
    if (layer !== 'precip') {
      expect(point.read(layer, DATE, 11)).toBeNull();
      expect(point.isLoading(layer)).toBe(true);
      await vi.waitFor(() => expect(onChange).toHaveBeenCalledOnce());
    }
    const z = SURFACE_MAX_ZOOM;
    const { x, y, px, py } = lngLatToTilePixel(SPOT.lng, SPOT.lat, z, 256);
    const window = await loadTerrainWindow(layer, z, x, y, loadDem);
    const seen = new Set<string>();
    for (const [hour, time] of [[11, '11:00'], [11.5, '11:30'], [12, '12:00']] as const) {
      const tile = renderSurfaceTile({ layer, z, x, y, time: `${DATE}T${time}`, store, terrain: window });
      const p = py * 256 + px;
      const value = point.read(layer, DATE, hour)!;
      const drawn = value.color!.match(/\d+/g)!.map(Number);
      // The overlay reads its colors from a table with fine steps
      for (let k = 0; k < 3; k++) expect(Math.abs(drawn[k] - tile.rgba[p * 4 + k])).toBeLessThanOrEqual(2);
      const digits = layer === 'wind' ? 0 : 1;
      if (tile.values[p] > 0.03 || layer !== 'precip') {
        expect(value.text.replace('−', '-')).toContain(tile.values[p].toFixed(digits));
      }
      seen.add(value.text);
    }
    expect(seen.size).toBe(3);
  });

  it('names the wind direction, and has no value on a day without forecast', async () => {
    const onChange = vi.fn();
    const point = new SurfacePoint(SPOT.lng, SPOT.lat, makeStore(), loadDem, onChange);
    point.read('wind', DATE, 12);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(point.read('wind', DATE, 12)!.text).toMatch(/^\d+ km\/h W$/);
    expect(point.read('wind', '2027-01-09', 12)).toBeNull();
  });

  it('follows a forecast that arrives later', () => {
    const store = makeStore();
    const point = new SurfacePoint(SPOT.lng, SPOT.lat, store, loadDem, () => {});
    expect(point.read('precip', DATE, 12)!.text).toBe('Rain 3.0 mm/h');
    for (const p of nodesForView(ALPS_WEATHER_BBOX, OVERVIEW_LEVEL)) {
      const hourly = { time: [`${DATE}T12:00`], precipitation: [7], cloud_cover: [100], snowfall: [0], weather_code: [63], cape: [0] };
      store.putNode(p.x, p.y, parseSurfaceNode({ elevation: 1500, hourly }, Date.now() + 1)!);
    }
    expect(point.read('precip', DATE, 12)!.text).toBe('Rain 7.0 mm/h');
  });

  it('has no value while terrain is missing', async () => {
    const onChange = vi.fn();
    const point = new SurfacePoint(SPOT.lng, SPOT.lat, makeStore(), () => Promise.reject(new Error('offline')), onChange);
    point.read('temp', DATE, 12);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledOnce());
    expect(point.read('temp', DATE, 12)).toBeNull();
    expect(point.isLoading('temp')).toBe(false);
  });

  it('names sun, cloud, rain, snow and lightning as the legend does', () => {
    const at = (mmh: number, cloudPct: number, snowMmh = 0, lightning = 0) =>
      precipPinValue({ mmh, cloudPct, snowMmh, lightning }).text;
    expect(at(0, 20)).toBe('Sun, 20% cloud');
    expect(at(0, 90)).toBe('Cloud, 90% cloud');
    expect(at(0.05, 90)).toBe('Rain <0.1 mm/h');
    expect(at(1.2, 90)).toBe('Rain 1.2 mm/h');
    expect(at(1.2, 90, 1)).toBe('Snow 1.2 mm/h');
    expect(at(1.2, 90, 0, 1)).toBe('Lightning 1.2 mm/h');
  });

  it('agrees with the red and green ground of the clouds', () => {
    const low = new Float32Array(FIELD_COLS * FIELD_ROWS * 4);
    for (let i = 0; i < low.length; i += 4) low.set([0.5, 1.2, 1.9, 0], i);
    const field: CloudField = { low, mid: new Float32Array(low.length) };
    const [z, size] = [9, 32];
    const { x, y } = lngLatToTilePixel(SPOT.lng, SPOT.lat, z, size);
    const groundM = new Float32Array(size * size).fill(1000);
    const { rgba } = renderCloudTileRgba({ field, z, x, y, tileSize: size, groundM });
    const seen = new Set<string>();
    for (let py = 0; py < size; py++) {
      for (let px = 0; px < size; px++) {
        const lng = ((x + (px + 0.5) / size) / 2 ** z) * 360 - 180;
        const value = cloudPinValue(field, lng, tileYToLat(y + (py + 0.5) / size, z), 1000)!;
        expect(value.color).toBe(css(rgba.subarray((py * size + px) * 4)));
        seen.add(value.color!);
      }
    }
    expect(seen).toEqual(new Set([css(CLOUD_ABOVE_RED_RGBA), css(CLOUD_CLEAR_GREEN_RGBA)]));
    expect(cloudPinValue(field, SPOT.lng, SPOT.lat, 3000)!.text).toBe('No cloud above');
    expect(cloudPinValue(field, 40, 47, 1000)).toBeNull();
  });

  it('has the snow value behind the drawn pixel, also where the fine grid fades out', () => {
    const grid = (bbox: WeatherGrid['bbox'], cm: number) =>
      ({
        bbox, cols: 3, rows: 3, times: ['t'],
        points: Array.from({ length: 9 }, (_, i) => ({ snowDepthCm: Float32Array.of(cm + i * 5) }) as WeatherGridPoint),
      }) as WeatherGrid;
    const base = grid([5, 43, 17, 49], 20);
    const refined = grid([11.3, 47.2, 11.5, 47.4], 180);
    const [z, size] = [10, 32];
    const { x, y } = lngLatToTilePixel(SPOT.lng, SPOT.lat, z, size);
    const { rgba } = renderWeatherTileRgba({
      layer: 'snow-height', z, x, y, tileSize: size, baseGrid: base, refinedGrid: refined, hourIdx: 0,
    });
    for (let p = 0; p < size * size; p++) {
      const lng = ((x + ((p % size) + 0.5) / size) / 2 ** z) * 360 - 180;
      const lat = tileYToLat(y + (Math.floor(p / size) + 0.5) / size, z);
      const value = snowPinValue('snow-height', gridValueAt('snow-height', base, refined, 0, lng, lat))!;
      expect(value.color).toBe(css(rgba.subarray(p * 4)));
    }
    expect(snowPinValue('snow-height', gridValueAt('snow-height', base, null, 0, 30, 47))).toBeNull();
  });

  it('never calls uncolored avalanche terrain safe', () => {
    const slabs = (over: Partial<SlabsBreakdown>) =>
      slabsPinValue({
        available: true, exposureScore: 0.68, msa40Deg: 38, dangerLevel: 3, snowlineMaskFactor: 1, tier: 'high', ...over,
      } as SlabsBreakdown);
    expect(slabs({}).text).toBe('High 68%');
    expect(slabs({ msa40Deg: 12 })).toMatchObject({ text: 'Not rated below 26°', color: null });
    expect(slabs({ snowlineMaskFactor: 0 })).toMatchObject({ text: 'Not rated, little snow', color: null });
    expect(slabs({ available: false, tier: 'unavailable' })).toMatchObject({ text: 'No bulletin', color: null });
  });
});

describe('Pin card', () => {
  const data = {
    placeName: 'Spot',
    weatherLoading: false,
    dem: { ...SPOT, elevation: 2000, slopeDeg: 36, aspectDeg: 0, aspectCardinal: 'N' },
    weather: { temperatureC: -7.5, precipMm: 0.4, windSpeedKmh: 28, windGustsKmh: 46, windDirectionDeg: 270, cloudTotal: 35, cloudAltitudeM: null, freezingLevelM: 1850 },
    avalanche: null,
    slabs: null,
  } as unknown as PointInspection;
  const color: Rgba = [1, 2, 3, 255];
  const temp = { id: 'temp' as const, text: '−6.9 °C', color: css(color), isKnown: true };

  it.each([false, true])('shows the active overlays once each (expanded: %s)', (expanded) => {
    const html = buildInspectorMarkup(data, 'summer', expanded, false, [temp, slopePinValue(36)]);
    expect(html).toContain('id="pin-value-temp"');
    expect(html).toContain('−6.9 °C');
    expect(html).toContain('rgb(1, 2, 3)');
    expect(html).toContain('id="pin-value-slope"');
    expect(html).not.toMatch(/-8°C|-7\.5 °C/);
  });

  it('keeps the point forecast while the overlay has no value', () => {
    const html = buildInspectorMarkup(data, 'summer', true, false, [missingPinValue('temp', false)]);
    expect(html).toContain('No data');
    expect(html).toContain('-7.5 °C');
  });
});
