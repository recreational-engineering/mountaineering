import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WeatherService,
  computeGridViewportRange,
  estimateDominantCloudAltitudeM,
  findHourIndexInTimes,
  getAvailableDatesFromTimes,
} from '../data/weather-grid';
import type { WeatherGrid, WeatherGridPoint } from '../types';

function makeGridPoint(
  overrides: Partial<WeatherGridPoint> & { lng?: number; lat?: number } = {}
): WeatherGridPoint {
  const times = overrides.times ?? ['2026-12-28T12:00', '2026-12-29T12:00'];
  const n = times.length;
  const fill = (v: number) => new Float32Array(n).fill(v);

  return {
    lng: overrides.lng ?? 11.4,
    lat: overrides.lat ?? 47.2,
    elevation: overrides.elevation ?? 1500,
    times,
    snowDepthCm: overrides.snowDepthCm ?? fill(80),
    snowfallCm: overrides.snowfallCm ?? fill(0),
    cloudTotal: overrides.cloudTotal ?? fill(60),
    cloudLow: overrides.cloudLow ?? fill(0),
    cloudMid: overrides.cloudMid ?? fill(0),
    cloudHigh: overrides.cloudHigh ?? fill(0),
    cloud925: overrides.cloud925 ?? fill(0),
    cloud850: overrides.cloud850 ?? fill(0),
    cloud750: overrides.cloud750 ?? fill(0),
    cloud700: overrides.cloud700 ?? fill(0),
    cloud600: overrides.cloud600 ?? fill(0),
    cloud500: overrides.cloud500 ?? fill(0),
    gh925: overrides.gh925 ?? fill(780),
    gh850: overrides.gh850 ?? fill(1480),
    gh750: overrides.gh750 ?? fill(2500),
    gh700: overrides.gh700 ?? fill(3050),
    gh600: overrides.gh600 ?? fill(4250),
    gh500: overrides.gh500 ?? fill(5600),
    windSpeedKmh: overrides.windSpeedKmh ?? fill(25),
    windGustsKmh: overrides.windGustsKmh ?? fill(40),
    windDirectionDeg: overrides.windDirectionDeg ?? fill(270),
    temperatureC: overrides.temperatureC ?? fill(-3),
    precipMm: overrides.precipMm ?? fill(0.5),
    rainMm: overrides.rainMm ?? fill(0),
    freezingLevelM: overrides.freezingLevelM ?? fill(1800),
    snowQuality: overrides.snowQuality ?? fill(72),
    snowAgeHours: overrides.snowAgeHours ?? fill(18),
    freshSnow24hCm: overrides.freshSnow24hCm ?? fill(10),
    freshSnow72hCm: overrides.freshSnow72hCm ?? fill(20),
  };
}

function makeTestGrid(points: WeatherGridPoint[], cols = 2, rows = 2): WeatherGrid {
  return {
    id: 'test-grid',
    bbox: [10.0, 46.0, 12.0, 48.0],
    cols,
    rows,
    times: points[0].times,
    points,
    fetchedAt: Date.now(),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Weather grid engine & pin-relative cloud altitude', () => {
  it('returns null cloud altitude when total cloud cover < 10%', () => {
    const pt = makeGridPoint({
      cloudTotal: new Float32Array([5, 9.9]),
      cloud850: new Float32Array([80, 80]),
    });
    expect(estimateDominantCloudAltitudeM(pt, 0)).toBeNull();
    expect(estimateDominantCloudAltitudeM(pt, 1)).toBeNull();
  });

  it('estimates weighted dominant cloud altitude across pressure levels (>= 15%)', () => {
    const pt = makeGridPoint({
      cloudTotal: new Float32Array([85, 85]),
      cloud850: new Float32Array([60, 0]),
      cloud700: new Float32Array([30, 0]),
      cloud500: new Float32Array([10, 0]), // < 15%, excluded when >= 15% levels exist
      gh850: new Float32Array([1500, 1500]),
      gh700: new Float32Array([3000, 3000]),
      gh500: new Float32Array([5600, 5600]),
    });

    // (60 * 1500 + 30 * 3000) / (60 + 30) = 180000 / 90 = 2000 m
    expect(estimateDominantCloudAltitudeM(pt, 0)).toBeCloseTo(2000, 3);
  });

  it('falls back to standard atmosphere heights when geopotential heights are missing', () => {
    const pt = makeGridPoint({
      cloudTotal: new Float32Array([70]),
      times: ['2026-12-29T12:00'],
      cloud750: new Float32Array([80]),
      gh750: new Float32Array([0]), // missing -> fallback 2470 m
    });

    expect(estimateDominantCloudAltitudeM(pt, 0)).toBeCloseTo(2470, 3);
  });

  it('falls back to highest-cloud pressure level when all levels < 15%, and to low/mid/high when all 0', () => {
    const faintPressure = makeGridPoint({
      times: ['2026-12-29T12:00'],
      cloudTotal: new Float32Array([25]),
      cloud850: new Float32Array([8]),
      cloud600: new Float32Array([12]),
      gh600: new Float32Array([4210]),
    });
    expect(estimateDominantCloudAltitudeM(faintPressure, 0)).toBeCloseTo(4210, 3);

    const lmhFallback = makeGridPoint({
      times: ['2026-12-29T12:00'],
      cloudTotal: new Float32Array([60]),
      cloudLow: new Float32Array([50]),
      cloudHigh: new Float32Array([50]),
    });
    // (50 * 1400 + 50 * 6800) / 100 = 4100 m
    expect(estimateDominantCloudAltitudeM(lmhFallback, 0)).toBeCloseTo(4100, 3);
  });

  it('computes pin-relative cloud offset sign & magnitude across viewport', () => {
    const times = ['2026-12-29T12:00'];
    // South points: low cloud deck at 1500m; North points: high cloud deck at 4200m
    const pSW = makeGridPoint({
      lng: 10,
      lat: 46,
      times,
      cloudTotal: new Float32Array([80]),
      cloud850: new Float32Array([80]),
      gh850: new Float32Array([1500]),
    });
    const pSE = makeGridPoint({
      lng: 12,
      lat: 46,
      times,
      cloudTotal: new Float32Array([80]),
      cloud850: new Float32Array([80]),
      gh850: new Float32Array([1500]),
    });
    const pNW = makeGridPoint({
      lng: 10,
      lat: 48,
      times,
      cloudTotal: new Float32Array([80]),
      cloud600: new Float32Array([80]),
      gh600: new Float32Array([4200]),
    });
    const pNE = makeGridPoint({
      lng: 12,
      lat: 48,
      times,
      cloudTotal: new Float32Array([80]),
      cloud600: new Float32Array([80]),
      gh600: new Float32Array([4200]),
    });

    const grid = makeTestGrid([pSW, pSE, pNW, pNE]);
    const pinGroundAltM = 2500;

    // Below pin: 1500 - 2500 = -1000m (negative -> green)
    // Above pin: 4200 - 2500 = +1700m (positive -> red)
    const range = computeGridViewportRange(grid, 'cloud', 0, [10, 46, 12, 48], pinGroundAltM);
    expect(range).not.toBeNull();
    expect(range!.min).toBeCloseTo(-1000, 1);
    expect(range!.max).toBeCloseTo(1700, 1);
  });

  it('finds tomorrow noon hour index and lists available dates from today onward', () => {
    const times: string[] = [];
    for (const day of ['2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30']) {
      for (let h = 0; h < 24; h++) {
        times.push(`${day}T${String(h).padStart(2, '0')}:00`);
      }
    }

    const dates = getAvailableDatesFromTimes(times, '2026-12-28');
    expect(dates).toEqual(['2026-12-28', '2026-12-29', '2026-12-30']);

    const tomorrowNoonIdx = findHourIndexInTimes(times, '2026-12-29', 12);
    expect(times[tomorrowNoonIdx]).toBe('2026-12-29T12:00');
    expect(tomorrowNoonIdx).toBe(3 * 24 + 12);
  });

  it('computes viewport min/max range for wind, temp, precip, snow-height, and snow-quality', () => {
    const times = ['2026-12-29T12:00'];
    const pSW = makeGridPoint({
      lng: 10,
      lat: 46,
      times,
      windSpeedKmh: new Float32Array([10]),
      temperatureC: new Float32Array([-12]),
      precipMm: new Float32Array([0]),
      snowDepthCm: new Float32Array([20]),
      snowQuality: new Float32Array([30]),
    });
    const pSE = makeGridPoint({
      lng: 12,
      lat: 46,
      times,
      windSpeedKmh: new Float32Array([30]),
      temperatureC: new Float32Array([2]),
      precipMm: new Float32Array([2]),
      snowDepthCm: new Float32Array([100]),
      snowQuality: new Float32Array([60]),
    });
    const pNW = makeGridPoint({
      lng: 10,
      lat: 48,
      times,
      windSpeedKmh: new Float32Array([40]),
      temperatureC: new Float32Array([-6]),
      precipMm: new Float32Array([4]),
      snowDepthCm: new Float32Array([140]),
      snowQuality: new Float32Array([80]),
    });
    const pNE = makeGridPoint({
      lng: 12,
      lat: 48,
      times,
      windSpeedKmh: new Float32Array([60]),
      temperatureC: new Float32Array([6]),
      precipMm: new Float32Array([8]),
      snowDepthCm: new Float32Array([220]),
      snowQuality: new Float32Array([95]),
    });

    const grid = makeTestGrid([pSW, pSE, pNW, pNE]);

    // Full grid viewport
    expect(computeGridViewportRange(grid, 'wind', 0, [10, 46, 12, 48], null)).toEqual({
      min: 10,
      max: 60,
    });
    expect(computeGridViewportRange(grid, 'temp', 0, [10, 46, 12, 48], null)).toEqual({
      min: -12,
      max: 6,
    });
    expect(computeGridViewportRange(grid, 'precip', 0, [10, 46, 12, 48], null)).toEqual({
      min: 0,
      max: 8,
    });
    expect(computeGridViewportRange(grid, 'snow-height', 0, [10, 46, 12, 48], null)).toEqual({
      min: 20,
      max: 220,
    });
    expect(computeGridViewportRange(grid, 'snow-quality', 0, [10, 46, 12, 48], null)).toEqual({
      min: 30,
      max: 95,
    });

    // Sub-viewport (center quadrant) should have tighter min/max than full grid
    const subWind = computeGridViewportRange(grid, 'wind', 0, [10.5, 46.5, 11.5, 47.5], null);
    expect(subWind).not.toBeNull();
    expect(subWind!.min).toBeGreaterThan(10);
    expect(subWind!.max).toBeLessThan(60);

    // Non-overlapping viewport returns null
    expect(computeGridViewportRange(grid, 'wind', 0, [20, 50, 22, 52], null)).toBeNull();
  });

  it('fetches 9x6 base grid with past_days=3&forecast_days=5, and exposes WorkerSnowGrid', async () => {
    const times = ['2026-12-28T12:00', '2026-12-29T12:00'];
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      expect(url).toContain('past_days=3');
      expect(url).toContain('forecast_days=5');
      expect(url).toContain('temperature_2m');
      expect(url).toContain('cloud_cover_925hPa');
      expect(url).toContain('geopotential_height_500hPa');

      const latsParam = new URL(url).searchParams.get('latitude') ?? '';
      const count = latsParam.split(',').length;
      expect(count).toBe(54); // 9 x 6

      const payload = Array.from({ length: count }, (_, idx) => ({
        latitude: 43.5 + (idx % 6),
        longitude: 4.5 + (idx % 9),
        elevation: 1600,
        hourly: {
          time: times,
          temperature_2m: [-4, -2],
          precipitation: [0, 1.2],
          rain: [0, 0],
          snowfall: [0, 2.5],
          snow_depth: [0.85, 0.9], // meters -> 85, 90 cm
          wind_speed_10m: [18, 22],
          wind_gusts_10m: [30, 38],
          wind_direction_10m: [270, 280],
          cloud_cover: [60, 80],
          cloud_cover_low: [20, 40],
          cloud_cover_mid: [40, 60],
          cloud_cover_high: [10, 20],
          cloud_cover_925hPa: [0, 0],
          cloud_cover_850hPa: [10, 20],
          cloud_cover_750hPa: [50, 70],
          cloud_cover_700hPa: [20, 40],
          cloud_cover_600hPa: [0, 10],
          cloud_cover_500hPa: [0, 0],
          geopotential_height_925hPa: [760, 760],
          geopotential_height_850hPa: [1460, 1460],
          geopotential_height_750hPa: [2480, 2480],
          geopotential_height_700hPa: [3020, 3020],
          geopotential_height_600hPa: [4200, 4200],
          geopotential_height_500hPa: [5570, 5570],
          freezing_level_height: [1400, 1600],
        },
      }));

      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    vi.stubGlobal('fetch', mockFetch);

    const svc = new WeatherService();
    const grid = await svc.ensureBaseGrid();

    expect(grid.cols).toBe(9);
    expect(grid.rows).toBe(6);
    expect(grid.points).toHaveLength(54);
    expect(Array.from(grid.points[0].temperatureC)).toEqual([-4, -2]);

    const workerSnow = svc.getWorkerSnowGrid(1);
    expect(workerSnow).not.toBeNull();
    expect(workerSnow!.cols).toBe(9);
    expect(workerSnow!.rows).toBe(6);
    expect(workerSnow!.snowDepthCm[0]).toBeCloseTo(90, 2);

    const sample = svc.sampleFromGrid(11.4, 47.2, 1, 2000);
    expect(sample).not.toBeNull();
    expect(sample!.cloudAltitudeM).not.toBeNull();
    expect(sample!.cloudOffsetFromPinM).toBeCloseTo(sample!.cloudAltitudeM! - 2000, 2);
  });

  it('persists base grid to localStorage and falls back with isCached=true when offline', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    });

    const times = ['2026-12-28T12:00', '2026-12-29T12:00'];
    const payload = Array.from({ length: 54 }, () => ({
      latitude: 47.2,
      longitude: 11.4,
      elevation: 1500,
      hourly: {
        time: times,
        temperature_2m: [-3, -2],
        precipitation: [0, 0.5],
        rain: [0, 0],
        snowfall: [0, 1],
        snow_depth: [1.1, 1.15],
        wind_speed_10m: [15, 20],
        wind_gusts_10m: [25, 30],
        wind_direction_10m: [260, 270],
        cloud_cover: [50, 70],
        cloud_cover_low: [20, 30],
        cloud_cover_mid: [30, 40],
        cloud_cover_high: [0, 10],
        cloud_cover_925hPa: [0, 0],
        cloud_cover_850hPa: [20, 30],
        cloud_cover_750hPa: [40, 50],
        cloud_cover_700hPa: [10, 20],
        cloud_cover_600hPa: [0, 0],
        cloud_cover_500hPa: [0, 0],
        geopotential_height_925hPa: [760, 760],
        geopotential_height_850hPa: [1460, 1460],
        geopotential_height_750hPa: [2470, 2470],
        geopotential_height_700hPa: [3010, 3010],
        geopotential_height_600hPa: [4200, 4200],
        geopotential_height_500hPa: [5570, 5570],
        freezing_level_height: [1500, 1600],
      },
    }));

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 }))
    );

    const onlineSvc = new WeatherService();
    const liveGrid = await onlineSvc.ensureBaseGrid();
    expect(liveGrid.isCached).toBe(false);
    expect(store.has('mt_weather_cache_v2')).toBe(true);

    // Simulate offline failure on a fresh service instance
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('Network offline');
      })
    );

    const offlineSvc = new WeatherService();
    const cachedGrid = await offlineSvc.ensureBaseGrid();
    expect(cachedGrid.isCached).toBe(true);
    expect(cachedGrid.points).toHaveLength(54);
    expect(cachedGrid.points[0].snowDepthCm[1]).toBeCloseTo(115, 1);

    vi.unstubAllGlobals();
  });

  it('prefers above-ground pressure levels in estimateDominantCloudAltitudeM for high-elevation peaks', () => {
    const highPeakPt = makeGridPoint({
      times: ['2026-12-29T12:00'],
      elevation: 3200,
      cloudTotal: new Float32Array([80]),
      cloud925: new Float32Array([90]), // 780 m -> underground at 3200 m peak!
      cloud850: new Float32Array([90]), // 1480 m -> underground at 3200 m peak!
      cloud600: new Float32Array([70]), // 4250 m -> above ground
      gh925: new Float32Array([780]),
      gh850: new Float32Array([1480]),
      gh600: new Float32Array([4250]),
    });

    expect(estimateDominantCloudAltitudeM(highPeakPt, 0)).toBeCloseTo(4250, 1);
  });

  it('expands tight z13 viewports into buffered 8x6 refined grids, avoids redundant fetches on small pans, and backs off on HTTP 429', async () => {
    const times = ['2026-12-28T12:00', '2026-12-29T12:00'];
    const makePayload = (count: number) =>
      Array.from({ length: count }, () => ({
        latitude: 47.26,
        longitude: 11.4,
        elevation: 1800,
        hourly: {
          time: times,
          temperature_2m: [-2, -1],
          precipitation: [0, 0.2],
          rain: [0, 0],
          snowfall: [0, 0.5],
          snow_depth: [0.9, 0.95],
          wind_speed_10m: [20, 24],
          wind_gusts_10m: [32, 36],
          wind_direction_10m: [270, 270],
          cloud_cover: [65, 70],
          cloud_cover_low: [20, 20],
          cloud_cover_mid: [40, 50],
          cloud_cover_high: [10, 10],
          cloud_cover_925hPa: [0, 0],
          cloud_cover_850hPa: [10, 10],
          cloud_cover_750hPa: [50, 60],
          cloud_cover_700hPa: [20, 20],
          cloud_cover_600hPa: [0, 0],
          cloud_cover_500hPa: [0, 0],
          geopotential_height_925hPa: [760, 760],
          geopotential_height_850hPa: [1460, 1460],
          geopotential_height_750hPa: [2470, 2470],
          geopotential_height_700hPa: [3010, 3010],
          geopotential_height_600hPa: [4200, 4200],
          geopotential_height_500hPa: [5570, 5570],
          freezing_level_height: [1600, 1700],
        },
      }));

    let fetchCount = 0;
    let return429 = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        fetchCount += 1;
        if (return429) {
          return new Response('Rate limit exceeded', { status: 429 });
        }
        const url = new URL(String(input));
        const count = (url.searchParams.get('latitude') ?? '').split(',').length;
        return new Response(JSON.stringify(makePayload(count)), { status: 200 });
      })
    );

    const svc = new WeatherService();
    // Tight z13 viewport around Innsbruck (< 0.05 deg wide) should NOT fall back to baseGrid
    const tightViewport: [number, number, number, number] = [11.38, 47.24, 11.42, 47.28];
    expect(svc.needsRefinedGrid(tightViewport, 13)).toBe(true);

    const refined = await svc.fetchRefinedGrid(tightViewport, 13);
    expect(refined.id).not.toBe('alps-base');
    expect(refined.cols).toBe(8);
    expect(refined.rows).toBe(6);
    expect(refined.points).toHaveLength(48);
    expect(fetchCount).toBe(1);

    // Small pan inside buffered refined bbox -> needsRefinedGrid is false, 0 extra fetches
    const nudgedViewport: [number, number, number, number] = [11.40, 47.25, 11.44, 47.29];
    expect(svc.needsRefinedGrid(nudgedViewport, 13)).toBe(false);
    const reused = await svc.fetchRefinedGrid(nudgedViewport, 13);
    expect(reused).toBe(refined);
    expect(fetchCount).toBe(1);

    // Simulate HTTP 429 when panning far away -> triggers cooldown and falls back gracefully
    await svc.ensureBaseGrid(); // populate baseGrid for fallback
    const fetchesBefore429 = fetchCount;
    return429 = true;
    const farViewport: [number, number, number, number] = [7.72, 45.98, 7.78, 46.03];
    const fallback1 = await svc.fetchRefinedGrid(farViewport, 13);
    expect(fallback1.id).toBe('alps-base');
    expect(fetchCount).toBe(fetchesBefore429 + 1);

    // Subsequent call during 429 cooldown skips network completely
    const fallback2 = await svc.fetchRefinedGrid([9.80, 46.48, 9.86, 46.53], 13);
    expect(fallback2.id).toBe('alps-base');
    expect(fetchCount).toBe(fetchesBefore429 + 1);

    vi.unstubAllGlobals();
  });
});

describe('the forecast at a pin', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Eight days from three days ago. The temperature is the number of the hour. */
  function servePoint() {
    const time = Array.from({ length: 8 * 24 }, (_, i) =>
      new Date(Date.UTC(2026, 11, 28, i)).toISOString().slice(0, 16)
    );
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ elevation: 3100, hourly: { time, temperature_2m: time.map((_, i) => i) } }))
    );
    vi.stubGlobal('fetch', fetchSpy);
    return fetchSpy;
  }

  it('follows the slider with its own values, without the grid of the whole Alps', async () => {
    const fetchSpy = servePoint();
    const service = new WeatherService();
    const at = (day: string, hour: number) => service.pointWeatherAt(12.6841, 47.1882, day, hour, 3198);
    expect(at('2027-01-01', 12)).toBeNull();
    await service.loadPointWeather(12.6841, 47.1882);

    const noon = at('2027-01-01', 12);
    expect(noon).toMatchObject({ time: '2027-01-01T12:00', temperatureC: 4 * 24 + 12, source: 'point' });
    expect(at('2027-01-01', 13)?.temperatureC).toBe(4 * 24 + 13);
    expect(at('2027-01-01', 12)).toEqual(noon);
    expect(at('2026-12-28', 0)?.temperatureC).toBe(0);
    // Nothing instead of another hour
    expect(at('2027-01-09', 12)).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
