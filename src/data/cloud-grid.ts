import { ALPS_WEATHER_BBOX } from '../config/alps';
import { isDeviceOnline } from '../platform/ios';
import type { WeatherGrid, WeatherGridPoint } from '../types';
import { getKvRecord, putKvRecord } from './offline-store';
import { recordOpenMeteoCalls, weightedCalls } from './open-meteo-budget';
import {
  buildCoords,
  createTimeoutSignal,
  deserializeGrid,
  normalizeGridPoint,
  OPEN_METEO_URL,
  sampleField,
  serializeGrid,
  type OpenMeteoResponse,
  type SerializedWeatherGrid,
} from './weather-grid';

const CLOUD_GRID_COLS = 22;
const CLOUD_GRID_ROWS = 12;
const CLOUD_KV_KEY = 'weather:cloud:v1';
/** Open-Meteo updates hourly at best. Reusing a fresh grid also saves its free request quota. */
const FRESH_MS = 60 * 60 * 1000;

// Ten variables is the most that Open-Meteo counts as a single call per location. The altitude of
// each pressure level varies little across the Alps, so it comes from the base grid instead.
const CLOUD_VARS = [
  'cloud_cover',
  'cloud_cover_low',
  'cloud_cover_mid',
  'cloud_cover_high',
  'cloud_cover_925hPa',
  'cloud_cover_850hPa',
  'cloud_cover_750hPa',
  'cloud_cover_700hPa',
  'cloud_cover_600hPa',
  'cloud_cover_500hPa',
].join(',');

const HEIGHT_FIELDS = ['gh925', 'gh850', 'gh750', 'gh700', 'gh600', 'gh500'] as const;

function withLevelHeights(pt: WeatherGridPoint, base: WeatherGrid): WeatherGridPoint {
  const baseIdx = pt.times.map((t) => base.times.indexOf(t));
  const heights = Object.fromEntries(
    HEIGHT_FIELDS.map((key) => [
      key,
      // 0 makes the cloud profile fall back to standard-atmosphere heights
      Float32Array.from(baseIdx, (h) =>
        h < 0 ? 0 : sampleField(base, (p) => p[key], h, pt.lng, pt.lat)
      ),
    ])
  );
  return { ...pt, ...heights };
}

/**
 * The single forecast grid behind the cloud view: fixed points across the whole Alps, whatever the
 * camera shows. The refined viewport grids are not used for clouds, because they are replaced as
 * the map moves and would change the clouds while the time stands still.
 */
export class CloudGridService {
  private grid: WeatherGrid | null = null;
  private settled = false;
  private inflight: Promise<void> | null = null;

  /** True once a load has finished. After a failed load the base grid is used. */
  isSettled(): boolean {
    return this.settled;
  }

  /** Requests new data on the next `ensure`. The current clouds stay up until it arrives. */
  invalidate(): void {
    this.settled = false;
  }

  ensure(base: WeatherGrid): Promise<void> {
    if (this.settled) return Promise.resolve();
    this.inflight ??= this.load(base)
      .then((grid) => {
        if (grid) this.grid = grid;
      })
      .catch((err) => {
        console.warn('[clouds] falling back to the coarse forecast grid:', err);
      })
      .finally(() => {
        this.settled = true;
        this.inflight = null;
      });
    return this.inflight;
  }

  /** Picks the grid and its hour index for a time of the base grid. */
  resolve(base: WeatherGrid, baseHourIdx: number): { grid: WeatherGrid; hourIdx: number } {
    const hourIdx = this.grid ? this.grid.times.indexOf(base.times[baseHourIdx]) : -1;
    return this.grid && hourIdx >= 0
      ? { grid: this.grid, hourIdx }
      : { grid: base, hourIdx: baseHourIdx };
  }

  private async load(base: WeatherGrid): Promise<WeatherGrid | null> {
    const stored = await getKvRecord<SerializedWeatherGrid>(CLOUD_KV_KEY).catch(() => null);
    const cached = stored ? deserializeGrid(stored) : null;
    if (cached && (!isDeviceOnline() || Date.now() - cached.fetchedAt < FRESH_MS)) return cached;
    if (!isDeviceOnline()) return null;

    try {
      const grid = await this.fetch(base);
      void putKvRecord(CLOUD_KV_KEY, serializeGrid(grid));
      return grid;
    } catch (err) {
      if (cached) return cached;
      throw err;
    }
  }

  private async fetch(base: WeatherGrid): Promise<WeatherGrid> {
    const coords = buildCoords(ALPS_WEATHER_BBOX, CLOUD_GRID_COLS, CLOUD_GRID_ROWS);
    const url =
      `${OPEN_METEO_URL}?latitude=${coords.map((p) => p.lat).join(',')}` +
      `&longitude=${coords.map((p) => p.lng).join(',')}` +
      `&hourly=${CLOUD_VARS}&forecast_days=5&timezone=auto`;
    recordOpenMeteoCalls(weightedCalls(coords.length, CLOUD_VARS.split(',').length));
    const timeout = createTimeoutSignal(12_000);
    try {
      const res = await fetch(url, { signal: timeout.signal });
      if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
      const list = (await res.json()) as OpenMeteoResponse[];
      if (!Array.isArray(list) || list.length !== coords.length) {
        throw new Error('Open-Meteo returned an incomplete cloud grid');
      }
      const points = list.map((raw, i) =>
        withLevelHeights(normalizeGridPoint(raw, coords[i].lng, coords[i].lat), base)
      );
      return {
        id: 'alps-cloud',
        bbox: ALPS_WEATHER_BBOX,
        cols: CLOUD_GRID_COLS,
        rows: CLOUD_GRID_ROWS,
        times: points[0].times,
        points,
        fetchedAt: Date.now(),
        isCached: false,
      };
    } finally {
      timeout.cleanup();
    }
  }
}
