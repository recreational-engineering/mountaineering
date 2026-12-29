import { describe, expect, it } from 'vitest';
import { ALPS_WEATHER_BBOX } from '../config/alps';
import { computeGridViewportRange, WeatherService } from '../data/weather-grid';
import { renderWeatherTileRgba, WeatherProtocolManager } from '../data/weather-protocol';
import type { WeatherGrid, WeatherGridPoint, WeatherLayerId } from '../types';

function makeGridPoint(
  lng: number,
  lat: number,
  opts: {
    cloudTotal?: number;
    cloud850?: number;
    gh850?: number;
    cloud600?: number;
    gh600?: number;
    wind?: number;
    temp?: number;
    precip?: number;
    snowDepthCm?: number;
    snowQuality?: number;
  } = {}
): WeatherGridPoint {
  const f = (v: number) => new Float32Array([v]);
  return {
    lng,
    lat,
    elevation: 1800,
    times: ['2026-12-30T12:00'],
    snowDepthCm: f(opts.snowDepthCm ?? 80),
    snowfallCm: f(2),
    cloudTotal: f(opts.cloudTotal ?? 80),
    cloudLow: f(opts.cloud850 ?? 0),
    cloudMid: f(opts.cloud600 ?? 0),
    cloudHigh: f(0),
    cloud925: f(0),
    cloud850: f(opts.cloud850 ?? 0),
    cloud750: f(0),
    cloud700: f(0),
    cloud600: f(opts.cloud600 ?? 0),
    cloud500: f(0),
    gh925: f(760),
    gh850: f(opts.gh850 ?? 1500),
    gh750: f(2470),
    gh700: f(3010),
    gh600: f(opts.gh600 ?? 4200),
    gh500: f(5570),
    windSpeedKmh: f(opts.wind ?? 35),
    windGustsKmh: f((opts.wind ?? 35) + 15),
    windDirectionDeg: f(270),
    temperatureC: f(opts.temp ?? -2),
    groundTempC: f(opts.temp ?? -2),
    precipMm: f(opts.precip ?? 2.5),
    rainMm: f(0),
    freezingLevelM: f(1600),
    snowQuality: f(opts.snowQuality ?? 72),
    snowAgeHours: f(12),
    freshSnow24hCm: f(18),
    freshSnow72hCm: f(25),
  };
}

function makeUniformGrid(
  id: string,
  bbox: [number, number, number, number],
  opts: Parameters<typeof makeGridPoint>[2] = {}
): WeatherGrid {
  const [w, s, e, n] = bbox;
  const cols = 2;
  const rows = 2;
  const points: WeatherGridPoint[] = [];
  for (let r = 0; r < rows; r++) {
    const lat = s + ((n - s) * r) / (rows - 1);
    for (let c = 0; c < cols; c++) {
      const lng = w + ((e - w) * c) / (cols - 1);
      points.push(makeGridPoint(lng, lat, opts));
    }
  }
  return {
    id,
    bbox,
    cols,
    rows,
    times: ['2026-12-30T12:00'],
    points,
    fetchedAt: Date.now(),
    isCached: false,
  };
}

// Tile covering Innsbruck / Zugspitze (~11°E, 47.3°N) at zoom 8: x=135, y=89
const INNSBRUCK_TILE = { z: 8, x: 135, y: 89 };
// Tile far outside the Alps (Atlantic Ocean)
const OUTSIDE_TILE = { z: 8, x: 60, y: 95 };

describe('renderWeatherTileRgba (weather:// protocol)', () => {
  it('renders visible RGBA pixels for all 6 weather layers inside the Alps', () => {
    const baseGrid = makeUniformGrid('base', ALPS_WEATHER_BBOX, {
      cloudTotal: 85,
      cloud850: 85,
      gh850: 1500,
      wind: 42,
      temp: -4,
      precip: 3.5,
      snowDepthCm: 120,
      snowQuality: 78,
    });

    const layers: WeatherLayerId[] = [
      'cloud',
      'wind',
      'temp',
      'precip',
      'snow-height',
      'snow-quality',
    ];

    for (const layer of layers) {
      const res = renderWeatherTileRgba({
        layer,
        ...INNSBRUCK_TILE,
        tileSize: 32,
        baseGrid,
        refinedGrid: null,
        hourIdx: 0,
        pinGroundAltM: null,
      });
      expect(res.hasVisible).toBe(true);
      expect(res.rgba.length).toBe(32 * 32 * 4);
      let nonZeroAlpha = 0;
      for (let i = 3; i < res.rgba.length; i += 4) {
        if (res.rgba[i] > 0) nonZeroAlpha++;
      }
      expect(nonZeroAlpha).toBeGreaterThan(500);
    }
  });

  it('switches cloud cover from grey (no pin) to green below pin / red above pin', () => {
    const lowCloudGrid = makeUniformGrid('low', ALPS_WEATHER_BBOX, {
      cloudTotal: 90,
      cloud850: 90,
      gh850: 1500,
      cloud600: 0,
    });
    const highCloudGrid = makeUniformGrid('high', ALPS_WEATHER_BBOX, {
      cloudTotal: 90,
      cloud850: 0,
      cloud600: 90,
      gh600: 4200,
    });

    const grey = renderWeatherTileRgba({
      layer: 'cloud',
      ...INNSBRUCK_TILE,
      tileSize: 16,
      baseGrid: lowCloudGrid,
      refinedGrid: null,
      hourIdx: 0,
      pinGroundAltM: null,
    });
    const below = renderWeatherTileRgba({
      layer: 'cloud',
      ...INNSBRUCK_TILE,
      tileSize: 16,
      baseGrid: lowCloudGrid,
      refinedGrid: null,
      hourIdx: 0,
      pinGroundAltM: 2800,
    });
    const above = renderWeatherTileRgba({
      layer: 'cloud',
      ...INNSBRUCK_TILE,
      tileSize: 16,
      baseGrid: highCloudGrid,
      refinedGrid: null,
      hourIdx: 0,
      pinGroundAltM: 2800,
    });

    const mid = (8 * 16 + 8) * 4;
    // No pin -> neutral grey (R, G, B close to each other)
    expect(Math.abs(grey.rgba[mid] - grey.rgba[mid + 1])).toBeLessThan(25);
    // Clouds at 1500 m below 2800 m pin -> green dominant
    expect(below.rgba[mid + 1]).toBeGreaterThan(below.rgba[mid] + 30);
    // Clouds at 4200 m above 2800 m pin -> red dominant
    expect(above.rgba[mid]).toBeGreaterThan(above.rgba[mid + 1] + 30);
  });

  it('falls back seamlessly from refinedGrid to baseGrid outside refinedGrid bbox', () => {
    const baseGrid = makeUniformGrid('base', ALPS_WEATHER_BBOX, { wind: 15 });
    const refinedGrid = makeUniformGrid('refined', [11.0, 47.1, 11.6, 47.5], { wind: 75 });

    // Tile covering Innsbruck spans both inside refinedGrid and outside refinedGrid (in baseGrid)
    const res = renderWeatherTileRgba({
      layer: 'wind',
      ...INNSBRUCK_TILE,
      tileSize: 32,
      baseGrid,
      refinedGrid,
      hourIdx: 0,
      pinGroundAltM: null,
    });

    expect(res.hasVisible).toBe(true);
    // All pixels in the Alps tile should be opaque (no missing hole outside refinedGrid)
    let opaqueCount = 0;
    for (let i = 3; i < res.rgba.length; i += 4) {
      if (res.rgba[i] > 0) opaqueCount++;
    }
    expect(opaqueCount).toBe(32 * 32);
  });

  it('returns hasVisible=false for tiles outside the Alps bbox', () => {
    const baseGrid = makeUniformGrid('base', ALPS_WEATHER_BBOX, { wind: 40 });
    const res = renderWeatherTileRgba({
      layer: 'wind',
      ...OUTSIDE_TILE,
      tileSize: 16,
      baseGrid,
      refinedGrid: null,
      hourIdx: 0,
      pinGroundAltM: null,
    });
    expect(res.hasVisible).toBe(false);
  });

  it('falls back to baseGrid in WeatherService.computeViewportRange when viewport moves outside refinedGrid', () => {
    const svc = new WeatherService();
    const baseGrid = makeUniformGrid('base', ALPS_WEATHER_BBOX, { wind: 22 });
    const refinedGrid = makeUniformGrid('refined', [11.0, 47.1, 11.6, 47.5], { wind: 68 });

    // Inject grids directly for deterministic unit testing
    (svc as unknown as { baseGrid: WeatherGrid; refinedGrid: WeatherGrid }).baseGrid = baseGrid;
    (svc as unknown as { baseGrid: WeatherGrid; refinedGrid: WeatherGrid }).refinedGrid =
      refinedGrid;

    // Viewport centered inside refinedGrid -> uses refinedGrid (~68 km/h)
    const insideRange = svc.computeViewportRange('wind', 0, [11.1, 47.2, 11.5, 47.4], null);
    expect(insideRange).not.toBeNull();
    expect(insideRange!.min).toBeCloseTo(68, 0);

    // Viewport panned far west (Chamonix) -> falls back to baseGrid (~22 km/h)
    const outsideRange = svc.computeViewportRange('wind', 0, [6.5, 45.7, 7.2, 46.1], null);
    expect(outsideRange).not.toBeNull();
    expect(outsideRange!.min).toBeCloseTo(22, 0);

    // Zoomed-out whole-Alps viewport -> falls back to baseGrid instead of tiny refinedGrid
    const wideRange = svc.computeViewportRange('wind', 0, [6.0, 44.5, 15.5, 48.0], null);
    expect(wideRange).not.toBeNull();
    expect(wideRange!.min).toBeCloseTo(22, 0);
    expect(computeGridViewportRange(baseGrid, 'wind', 0, [6.0, 44.5, 15.5, 48.0], null)?.min).toBeCloseTo(22, 0);
  });

  it('renders orange at pin altitude and blue for clear sky when pin is placed (transparent without pin)', () => {
    const midCloudGrid = makeUniformGrid('mid', ALPS_WEATHER_BBOX, {
      cloudTotal: 85,
      cloud850: 85,
      gh850: 2500,
    });
    const clearGrid = makeUniformGrid('clear', ALPS_WEATHER_BBOX, {
      cloudTotal: 0,
      cloud850: 0,
      cloud600: 0,
    });

    const atPin = renderWeatherTileRgba({
      layer: 'cloud',
      ...INNSBRUCK_TILE,
      tileSize: 16,
      baseGrid: midCloudGrid,
      refinedGrid: null,
      hourIdx: 0,
      pinGroundAltM: 2500,
    });
    const clearWithPin = renderWeatherTileRgba({
      layer: 'cloud',
      ...INNSBRUCK_TILE,
      tileSize: 16,
      baseGrid: clearGrid,
      refinedGrid: null,
      hourIdx: 0,
      pinGroundAltM: 2500,
    });
    const clearNoPin = renderWeatherTileRgba({
      layer: 'cloud',
      ...INNSBRUCK_TILE,
      tileSize: 16,
      baseGrid: clearGrid,
      refinedGrid: null,
      hourIdx: 0,
      pinGroundAltM: null,
    });

    const mid = (8 * 16 + 8) * 4;
    // Cloud at pin height -> orange (R > G > B, G >= 90)
    expect(atPin.rgba[mid]).toBeGreaterThan(atPin.rgba[mid + 1]);
    expect(atPin.rgba[mid + 1]).toBeGreaterThan(atPin.rgba[mid + 2]);
    expect(atPin.rgba[mid + 1]).toBeGreaterThanOrEqual(90);

    // Clear sky with pin -> blue (B > R, B > G, A > 0)
    expect(clearWithPin.hasVisible).toBe(true);
    expect(clearWithPin.rgba[mid + 3]).toBeGreaterThan(0);
    expect(clearWithPin.rgba[mid + 2]).toBeGreaterThan(clearWithPin.rgba[mid]);
    expect(clearWithPin.rgba[mid + 2]).toBeGreaterThan(clearWithPin.rgba[mid + 1]);

    // Clear sky without pin -> stays transparent
    expect(clearNoPin.hasVisible).toBe(false);
  });

  it('WeatherProtocolManager only increments cloudVersion when only pinGroundAltM changes and skips unchanged updates', () => {
    const mgr = new WeatherProtocolManager();
    const grid = makeUniformGrid('base', ALPS_WEATHER_BBOX, { wind: 20 });

    const v1 = mgr.updateState(grid, null, 0, null);
    expect(v1.weatherVersion).toBe(2);
    expect(v1.cloudVersion).toBe(2);

    // Unchanged state -> neither version increments
    const vSame = mgr.updateState(grid, null, 0, null);
    expect(vSame).toEqual(v1);

    // Only pin changes -> only cloudVersion increments
    const vPin = mgr.updateState(grid, null, 0, 2600);
    expect(vPin.weatherVersion).toBe(v1.weatherVersion);
    expect(vPin.cloudVersion).toBe(v1.cloudVersion + 1);
    expect(mgr.getVersionForLayer('wind')).toBe(vPin.weatherVersion);
    expect(mgr.getVersionForLayer('cloud')).toBe(vPin.cloudVersion);

    // Hour changes -> both increment
    const vHour = mgr.updateState(grid, null, 1, 2600);
    expect(vHour.weatherVersion).toBe(vPin.weatherVersion + 1);
    expect(vHour.cloudVersion).toBe(vPin.cloudVersion + 1);
  });

  it('smoothly feathers clear-sky blue to cloudy red across a gradient grid without harsh edge jumps', () => {
    // 4x4 grid over Innsbruck: west side clear (0% cloud), east side high cloud (90% at 4200 m)
    const bbox: [number, number, number, number] = [10.0, 46.5, 12.5, 48.0];
    const cols = 4;
    const rows = 4;
    const points: WeatherGridPoint[] = [];
    for (let r = 0; r < rows; r++) {
      const lat = bbox[1] + ((bbox[3] - bbox[1]) * r) / (rows - 1);
      for (let c = 0; c < cols; c++) {
        const lng = bbox[0] + ((bbox[2] - bbox[0]) * c) / (cols - 1);
        const cloudy = c >= 2;
        points.push(
          makeGridPoint(lng, lat, {
            cloudTotal: cloudy ? 90 : 0,
            cloud600: cloudy ? 90 : 0,
            gh600: 4200,
          })
        );
      }
    }
    const gradGrid: WeatherGrid = {
      id: 'grad',
      bbox,
      cols,
      rows,
      times: ['2026-12-30T12:00'],
      points,
      fetchedAt: Date.now(),
      isCached: false,
    };

    const res = renderWeatherTileRgba({
      layer: 'cloud',
      ...INNSBRUCK_TILE,
      tileSize: 64,
      baseGrid: gradGrid,
      refinedGrid: null,
      hourIdx: 0,
      pinGroundAltM: 2500,
    });

    expect(res.hasVisible).toBe(true);
    // Scan horizontal centerline from west (clear blue) to east (cloudy red):
    // There must be low-alpha feathered pixels (alpha <= 60) between the blue and red zones
    const row = 32;
    let sawBlue = false;
    let sawFeathered = false;
    let sawRed = false;
    for (let px = 0; px < 64; px++) {
      const p = (row * 64 + px) * 4;
      const [r, _g, b, a] = [res.rgba[p], res.rgba[p + 1], res.rgba[p + 2], res.rgba[p + 3]];
      if (b > r + 40 && a >= 100) sawBlue = true;
      if (a > 0 && a <= 60) sawFeathered = true;
      if (r > b + 40 && a >= 100) sawRed = true;
    }
    expect(sawBlue).toBe(true);
    expect(sawFeathered).toBe(true);
    expect(sawRed).toBe(true);
  });
});
