import { ALPS_WEATHER_BBOX } from '../config/alps';
import { isDeviceOnline } from '../platform/ios';
import type { GeoJsonFeature, GeoJsonFeatureCollection, LayerId, WeatherGrid, WeatherGridPoint, WorkerSnowGrid } from '../types';
import { COARSEST_FILE_LEVEL, fileTilesForView, ForecastFiles, type FileValue } from './forecast-files';
import { BASE_ROWS, FINEST_LEVEL, LATTICE_COLS, LATTICE_ROWS } from './lattice';
import { getKvRecord, listKvByPrefix, putKvRecord } from './offline-store';
import {
  blockOpenMeteo,
  loadWithinLimit,
  openMeteoWaitMs,
  recordOpenMeteoCalls,
  weightedCalls,
} from './open-meteo-budget';
import type { MeasuredPrecip } from './measured-precip';
import type { SatelliteClouds } from './satellite-clouds';
import { sampleField } from './weather-grid';

/**
 * Forecast store behind the temperature, precipitation, wind and snow overlays.
 *
 * The forecast comes from the files that are published with the app, see `forecast-files.ts`. Where
 * they have none, single points are requested from Open-Meteo.
 *
 * Forecast points sit on one fixed lattice over the Alps whose spacing halves at
 * every level, so each coarse point is also a point of all finer levels. Zooming
 * in only ever adds points between existing ones: a value that is already on the
 * map never moves or gets re-interpolated from a different grid.
 */
export const SURFACE_LAYERS = [
  'wind', 'temp', 'precip', 'snow-height', 'snow-quality', 'new-snow-24', 'new-snow-72',
] as const satisfies readonly LayerId[];
export type SurfaceLayerId = (typeof SURFACE_LAYERS)[number];

export function isSurfaceLayer(id: string): id is SurfaceLayerId {
  return (SURFACE_LAYERS as readonly string[]).includes(id);
}

/** Everything a point of the forecast can be sampled for. */
export type SurfaceField = SurfaceLayerId | 'cloud' | 'snow' | 'lightning';

type Bbox = [number, number, number, number];

/**
 * Open-Meteo shifts temperature from the model cell's height to
 * the requested point's height with this fixed rate. Undoing and re-applying it
 * per terrain pixel reproduces what the API itself answers for that pixel.
 */
export const LAPSE_C_PER_M = 0.0065;

export { FINEST_LEVEL, LATTICE_COLS, LATTICE_ROWS };
export const OVERVIEW_LEVEL = 1;
/** Points about 14 km apart, requested where the prepared files have no forecast. The same at every zoom. */
const GAP_LEVEL = 3;

const MAX_FOCUS_NODES = 180;
/** Overview points are loaded this far beyond the view, so panning never shows a gap. */
const OVERVIEW_MARGIN_DEG = 1;
const MAX_SURROUND_NODES = 70;
const MAX_NODES_PER_REQUEST = 100;
const MAX_STORED_NODES = 1500;
const REFRESH_AFTER_MS = 60 * 60 * 1000;
const EXPIRE_AFTER_MS = 3 * 60 * 60 * 1000;
const FORECAST_DAYS = 5;
/** A forecast file that failed to load is asked for again after this time. */
const FILE_RETRY_MS = 8000;
/** Points about 3.5 km apart. */
const SNOW_MASK_LEVEL = 5;

const OPEN_METEO_URL = 'https://api.open-meteo.com/v1/forecast';
const KV_PASSIVE_KEY = 'weather:surface:v2';
export const KV_SURFACE_PACK_PREFIX = 'weather:surfacepack:';

const HOURLY = [
  'temperature_2m',
  'precipitation',
  'wind_speed_10m',
  'wind_direction_10m',
  'cloud_cover',
  'snowfall',
  'weather_code',
  'cape',
] as const;

export interface SurfaceNode {
  elevation: number;
  times: string[];
  /**
   * Air temperature 2 m above the ground at `elevation`. The model's own surface temperature
   * is not used: under a snow cover it stays near 0 °C, so a winter map would show no differences.
   */
  groundTempC: Float32Array;
  precipMm: Float32Array;
  windKmh: Float32Array;
  windFromDeg: Float32Array;
  /** The next three are missing in offline packs saved before they were added. */
  cloudPct?: Float32Array;
  /** Snow as mm of water per hour, contained in `precipMm`. */
  snowMm?: Float32Array;
  /** 1 where lightning can occur, else 0. */
  lightning?: Float32Array;
  fetchedAt: number;
}

export interface RawSurfaceResponse {
  elevation?: number | null;
  hourly?: { time?: string[] } & Partial<
    Record<(typeof HOURLY)[number], Array<number | null>>
  >;
}

interface StoredNodes {
  v: 1;
  keys: number[];
  nodes: SurfaceNode[];
}

export interface EnsureResult {
  /** Every point the view needs is present and fresh. */
  complete: boolean;
  /** Set when the free request limit is used up: try again after this delay. */
  retryInMs: number | null;
}

/** NaN marks "no value", which must never be drawn as 0. */
function toSeries(
  values: Array<number | null> | undefined,
  length: number
): Float32Array {
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) out[i] = values?.[i] ?? NaN;
  return out;
}

/** Open-Meteo reports snowfall in cm and counts 0.7 cm for each mm of water. */
export const SNOW_CM_PER_MM = 0.7;
/** WMO codes from 95 on are thunderstorms. */
const THUNDERSTORM_CODE = 95;
/** Energy for thunderclouds (J/kg) from which Open-Meteo itself calls rain a convective shower. */
const LIGHTNING_CAPE = 800;

export function parseSurfaceNode(raw: RawSurfaceResponse, fetchedAt: number): SurfaceNode | null {
  const times = raw.hourly?.time;
  if (!times || times.length === 0 || !Number.isFinite(raw.elevation)) return null;
  const h = raw.hourly!;
  const snowCm = toSeries(h.snowfall, times.length);
  const code = toSeries(h.weather_code, times.length);
  const cape = toSeries(h.cape, times.length);
  return {
    elevation: raw.elevation as number,
    times,
    groundTempC: toSeries(h.temperature_2m, times.length),
    precipMm: toSeries(h.precipitation, times.length),
    windKmh: toSeries(h.wind_speed_10m, times.length),
    windFromDeg: toSeries(h.wind_direction_10m, times.length),
    cloudPct: toSeries(h.cloud_cover, times.length),
    snowMm: snowCm.map((cm) => cm / SNOW_CM_PER_MM),
    lightning: code.map((c, i) =>
      Number.isNaN(c) && Number.isNaN(cape[i])
        ? NaN
        : Number(c >= THUNDERSTORM_CODE || cape[i] >= LIGHTNING_CAPE)
    ),
    fetchedAt,
  };
}

function seriesOf(node: SurfaceNode, field: SurfaceField): Float32Array | undefined {
  switch (field) {
    case 'temp':
      return node.groundTempC;
    case 'wind':
      return node.windKmh;
    case 'precip':
      return node.precipMm;
    case 'cloud':
      return node.cloudPct;
    case 'snow':
      return node.snowMm;
    case 'lightning':
      return node.lightning;
    default:
      return undefined;
  }
}

const FILE_VALUES: Record<SurfaceField, FileValue> = {
  temp: 'seaLevelTemp',
  wind: 'speed',
  precip: 'water',
  cloud: 'cloud',
  snow: 'snow',
  lightning: 'lightning',
  'snow-height': 'depth',
  'snow-quality': 'quality',
  'new-snow-24': 'fresh24',
  'new-snow-72': 'fresh72',
};

/** Snow comes from the grid of the whole Alps where the files have none. */
const GRID_VALUES: Partial<Record<SurfaceField, (p: WeatherGridPoint) => Float32Array>> = {
  'snow-height': (p) => p.snowDepthCm,
  'snow-quality': (p) => p.snowQuality,
  'new-snow-24': (p) => p.freshSnow24hCm,
  'new-snow-72': (p) => p.freshSnow72hCm,
};

const nodeKey = (x: number, y: number) => y * (LATTICE_COLS + 1) + x;

export function latticeToLngLat(x: number, y: number): { lng: number; lat: number } {
  const [w, s, e, n] = ALPS_WEATHER_BBOX;
  return {
    lng: Number((w + ((e - w) * x) / LATTICE_COLS).toFixed(5)),
    lat: Number((s + ((n - s) * y) / LATTICE_ROWS).toFixed(5)),
  };
}

function lngLatToLattice(lng: number, lat: number): { x: number; y: number } {
  const [w, s, e, n] = ALPS_WEATHER_BBOX;
  return {
    x: ((lng - w) / (e - w)) * LATTICE_COLS,
    y: ((lat - s) / (n - s)) * LATTICE_ROWS,
  };
}

/** Approximate north-south spacing of forecast points at a level, in km. */
export function levelSpacingKm(level: number): number {
  const [, s, , n] = ALPS_WEATHER_BBOX;
  return ((n - s) / (BASE_ROWS << level)) * 111.2;
}

/** Lattice points a view needs at `level`, plus one ring so its edges can blend. */
export function nodesForView(bbox: Bbox, level: number): Array<{ x: number; y: number }> {
  const step = 1 << (FINEST_LEVEL - level);
  const a = lngLatToLattice(bbox[0], bbox[1]);
  const b = lngLatToLattice(bbox[2], bbox[3]);
  const maxI = LATTICE_COLS / step;
  const maxJ = LATTICE_ROWS / step;
  const i0 = Math.max(0, Math.floor(a.x / step) - 1);
  const j0 = Math.max(0, Math.floor(a.y / step) - 1);
  const i1 = Math.min(maxI, Math.ceil(b.x / step) + 1);
  const j1 = Math.min(maxJ, Math.ceil(b.y / step) + 1);
  const out: Array<{ x: number; y: number }> = [];
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) out.push({ x: i * step, y: j * step });
  }
  return out;
}

/** Finest level whose points for `bbox` stay within `maxNodes`. */
export function levelForView(bbox: Bbox, maxNodes = MAX_FOCUS_NODES): number {
  for (let level = FINEST_LEVEL; level > OVERVIEW_LEVEL; level--) {
    if (nodesForView(bbox, level).length <= maxNodes) return level;
  }
  return OVERVIEW_LEVEL;
}

/**
 * The part of a view that deserves full detail. A tilted 3D view reaches far
 * towards the horizon, which would otherwise dilute detail in the foreground.
 */
export function focusBbox(bbox: Bbox, center: [number, number], zoom: number): Bbox {
  const halfLng = (360 / (512 * 2 ** zoom)) * 600;
  const halfLat = halfLng * 0.62;
  const out: Bbox = [
    Math.max(bbox[0], center[0] - halfLng),
    Math.max(bbox[1], center[1] - halfLat),
    Math.min(bbox[2], center[0] + halfLng),
    Math.min(bbox[3], center[1] + halfLat),
  ];
  return out[0] < out[2] && out[1] < out[3] ? out : bbox;
}

const smoothstep = (t: number) => t * t * (3 - 2 * t);

/** Whether the points around a point exist, as far as they lie on the lattice. */
function neighboursExist(x: number, y: number, step: number, exists: (x: number, y: number) => boolean): boolean {
  for (let ny = y - step; ny <= y + step; ny += step) {
    for (let nx = x - step; nx <= x + step; nx += step) {
      if (nx < 0 || ny < 0 || nx > LATTICE_COLS || ny > LATTICE_ROWS) continue;
      if (!exists(nx, ny)) return false;
    }
  }
  return true;
}

function setWind(day: NodeDay, h: number, fromDeg: number, kmh: number): void {
  const rad = (fromDeg * Math.PI) / 180;
  const strength = Math.max(0.1, kmh);
  day.east[h] = strength * Math.sin(rad);
  day.north[h] = strength * Math.cos(rad);
}

/** Full hour of a time ("YYYY-MM-DDTHH:MM", with seconds or not) and the share of the way to the next one. */
function hourOf(time: string): { h: number; t: number } {
  const minutes = Number(time.slice(14, 16)) + (Number(time.slice(17, 19)) || 0) / 60;
  return { h: Number(time.slice(11, 13)), t: minutes / 60 };
}

export interface SurfaceSample {
  /** Forecast value; for temperature, reduced to sea level (see LAPSE_C_PER_M). */
  value: number;
  /** Spacing level of the finest data used here. */
  level: number;
}

/** Every full hour of a day and the first one of the next, so that all of the day lies between two. */
export const DAY_STEPS = 25;

export interface DaySampler {
  /** The forecast for each step of the day. NaN where there is none. */
  values(lng: number, lat: number): Float32Array;
  /** Level of the finest data used at a position, 0 where there is none. */
  level(lng: number, lat: number): number;
  /**
   * The wind for each step as east and north parts of where it blows from, two numbers per step.
   * Only its angle counts, the length means nothing.
   */
  windFrom(lng: number, lat: number): Float32Array;
}

interface NodeDay {
  values: Float32Array;
  east: Float32Array;
  north: Float32Array;
}

/** What was observed in the hours that have passed. It corrects the precipitation layer. */
export interface Observations {
  precip: MeasuredPrecip;
  clouds: SatelliteClouds;
}

/** Lattice steps between two points of the cloud field. */
const CLOUD_FIELD_STEP = 4;

/** Where a day's forecast points come from. */
interface NodeSource {
  coarsest: number;
  finest: number;
  day(level: number, x: number, y: number): NodeDay | null;
  /** True when all neighbours at this level exist, so the finer data may fully apply. */
  isInterior(level: number, x: number, y: number): boolean;
}

export class SurfaceWeatherStore {
  private nodes = new Map<number, SurfaceNode>();
  private inflight = new Set<number>();
  private interior = new Map<number, boolean>();
  private hourIndex = new WeakMap<string[], Map<string, number>>();
  private version = 1;
  private samplers: { state: string; held: Map<string, DaySampler> } = { state: '', held: new Map() };
  private grid: WeatherGrid | null = null;
  private restored: Promise<void> | null = null;
  /** Older forecasts are better than none once a refresh has failed. */
  private allowExpired = false;

  /** Without observations every hour shows the forecast. */
  constructor(
    readonly files = new ForecastFiles(),
    private readonly observations: Observations | null = null
  ) {}

  getVersion(): number {
    const { observations: seen } = this;
    return this.version + this.files.getVersion() + (seen ? seen.precip.getVersion() + seen.clouds.getVersion() : 0);
  }

  get size(): number {
    return this.nodes.size + this.files.size + (this.grid ? 1 : 0);
  }

  /** False while the files of a day are still on their way, so that the day before stays up. */
  isReady(date: string): boolean {
    return this.nodes.size > 0 || this.files.isReady(date);
  }

  /** The grid of the whole Alps, which has snow where nothing finer does. */
  setGrid(grid: WeatherGrid | null): void {
    if (this.grid === grid) return;
    this.grid = grid;
    this.version += 1;
  }

  isServingExpired(): boolean {
    return this.allowExpired || !isDeviceOnline();
  }

  putNode(x: number, y: number, node: SurfaceNode): void {
    const key = nodeKey(x, y);
    const existing = this.nodes.get(key);
    if (existing && existing.fetchedAt > node.fetchedAt) return;
    this.nodes.delete(key);
    this.nodes.set(key, node);
    this.interior.clear();
    this.version += 1;
  }

  private usable(node: SurfaceNode | undefined): node is SurfaceNode {
    if (!node) return false;
    return this.isServingExpired() || Date.now() - node.fetchedAt < EXPIRE_AFTER_MS;
  }

  private indexOfHour(times: string[], time: string): number {
    let map = this.hourIndex.get(times);
    if (!map) {
      map = new Map(times.map((t, i) => [t.slice(0, 13), i]));
      this.hourIndex.set(times, map);
    }
    return map.get(time.slice(0, 13)) ?? -1;
  }

  /** True when all neighbours at this level exist, so the finer data may fully apply. */
  private isInterior(x: number, y: number, step: number): boolean {
    const key = nodeKey(x, y) * 1024 + step;
    let known = this.interior.get(key);
    if (known === undefined) {
      known = neighboursExist(x, y, step, (nx, ny) => this.usable(this.nodes.get(nodeKey(nx, ny))));
      this.interior.set(key, known);
    }
    return known;
  }

  /**
   * Forecast at a position from the finest points loaded there, fading into the
   * coarser level where a detailed area ends. Independent of the map zoom.
   */
  sample(layer: SurfaceField, lng: number, lat: number, time: string): SurfaceSample | null {
    const sampler = this.keptSampler(layer, time.slice(0, 10));
    const { h, t } = hourOf(time);
    const values = sampler.values(lng, lat);
    const value = t === 0 ? values[h] : values[h] * (1 - t) + values[h + 1] * t;
    return Number.isNaN(value) ? null : { value, level: sampler.level(lng, lat) };
  }

  /** Direction the wind blows from, averaged as a vector over the finest loaded cell. */
  sampleWindFromDeg(lng: number, lat: number, time: string): number | null {
    const from = this.keptSampler('wind', time.slice(0, 10)).windFrom(lng, lat);
    const { h, t } = hourOf(time);
    const part = (k: number) => (t === 0 ? from[h * 2 + k] : from[h * 2 + k] * (1 - t) + from[h * 2 + 2 + k] * t);
    const deg = (Math.atan2(part(0), part(1)) * 180) / Math.PI;
    return Number.isNaN(deg) ? null : (deg + 360) % 360;
  }

  /** Readings at many single places share the points that they have read. */
  private keptSampler(layer: SurfaceField, date: string): DaySampler {
    // Points also expire with time
    const state = `${this.getVersion()}/${this.isServingExpired()}/${Math.floor(Date.now() / 60_000)}`;
    if (this.samplers.state !== state) this.samplers = { state, held: new Map() };
    const { held } = this.samplers;
    const key = `${layer}/${date}`;
    let sampler = held.get(key);
    if (!sampler) {
      if (held.size >= 8) held.clear();
      held.set(key, (sampler = this.daySampler(layer, date)));
    }
    return sampler;
  }

  /** Forecast points requested one by one. */
  private pointSource(layer: SurfaceField, hours: string[]): NodeSource {
    const days = new Map<number, NodeDay | null>();
    return {
      coarsest: OVERVIEW_LEVEL,
      finest: FINEST_LEVEL,
      isInterior: (level, x, y) => this.isInterior(x, y, 1 << (FINEST_LEVEL - level)),
      day: (_, x, y) => {
        const key = nodeKey(x, y);
        let day = days.get(key);
        if (day !== undefined) return day;
        const node = this.nodes.get(key);
        const series = this.usable(node) ? seriesOf(node, layer) : undefined;
        day = null;
        if (node && series) {
          const make = () => new Float32Array(DAY_STEPS).fill(NaN);
          day = { values: make(), east: make(), north: make() };
          const offset = layer === 'temp' ? LAPSE_C_PER_M * node.elevation : 0;
          for (let h = 0; h < DAY_STEPS; h++) {
            const i = this.indexOfHour(node.times, hours[h]);
            if (i < 0) continue;
            day.values[h] = series[i] + offset;
            setWind(day, h, node.windFromDeg[i], node.windKmh[i]);
          }
        }
        days.set(key, day);
        return day;
      },
    };
  }

  /** The files published with the app. */
  private fileSource(layer: SurfaceField, date: string): NodeSource {
    const { files } = this;
    const days = new Map<number, NodeDay | null>();
    const interior = new Map<number, boolean>();
    const keyAt = (level: number, x: number, y: number) => nodeKey(x, y) * 8 + level;
    return {
      coarsest: COARSEST_FILE_LEVEL,
      finest: files.finestLevel(date) ?? 0,
      isInterior: (level, x, y) => {
        const key = keyAt(level, x, y);
        let known = interior.get(key);
        if (known === undefined) {
          known = neighboursExist(x, y, 1 << (FINEST_LEVEL - level), (nx, ny) => files.has(date, level, nx, ny));
          interior.set(key, known);
        }
        return known;
      },
      day: (level, x, y) => {
        const key = keyAt(level, x, y);
        let day = days.get(key);
        if (day !== undefined) return day;
        const forecast = files.read(FILE_VALUES[layer], date, level, x, y);
        const values = forecast && this.observed(layer, forecast, date, level, x, y);
        day = values && { values, east: values, north: values };
        if (day && layer === 'wind') {
          const from = files.read('direction', date, level, x, y)!;
          day.east = new Float32Array(DAY_STEPS);
          day.north = new Float32Array(DAY_STEPS);
          for (let h = 0; h < DAY_STEPS; h++) setWind(day, h, from[h], values![h]);
        }
        days.set(key, day);
        return day;
      },
    };
  }

  /** Corrects the forecast of a day at a point by what was observed there. */
  private observed(layer: SurfaceField, forecast: Float32Array, date: string, level: number, x: number, y: number): Float32Array {
    const { observations, files } = this;
    if (!observations) return forecast;
    if (layer === 'cloud') {
      return forecast.map((pct, h) => {
        const seen = observations.clouds.coverAt(date, h, x / CLOUD_FIELD_STEP, y / CLOUD_FIELD_STEP);
        return seen ? pct + (seen.cover * 100 - pct) * seen.weight : pct;
      });
    }
    if (layer !== 'precip' && layer !== 'snow') return forecast;
    const seen = observations.precip.seriesAt(date, level, x, y);
    // Whether it fell as snow was not measured. Files without the share of snow stay as they are.
    const snowShare = seen && files.read('snowShare', date, level, x, y);
    if (!seen || !snowShare) return forecast;
    return forecast.map((mm, h) => {
      if (seen.weight[h] === 0 || Number.isNaN(snowShare[h])) return mm;
      const measured = layer === 'snow' ? seen.mm[h] * snowShare[h] : seen.mm[h];
      return mm * (1 - seen.weight[h]) + measured;
    });
  }

  /** Reads a whole day at once. For one use, not to be kept. */
  daySampler(layer: SurfaceField, date: string): DaySampler {
    const start = Date.parse(`${date}T00:00Z`);
    const hours = Array.from({ length: DAY_STEPS }, (_, h) =>
      new Date(start + h * 3_600_000).toISOString().slice(0, 13)
    );
    // Later ones cover earlier ones
    const sources = [this.pointSource(layer, hours), this.fileSource(layer, date)];
    const { grid } = this;
    const gridValue = GRID_VALUES[layer];
    const gridHours = grid && gridValue ? hours.map((hour) => this.indexOfHour(grid.times, hour)) : null;

    /** The four points around a position at a level with their weights, or null where one is missing. */
    const cellAt = (source: NodeSource, x: number, y: number, level: number) => {
      const step = 1 << (FINEST_LEVEL - level);
      const x0 = Math.min(LATTICE_COLS - step, Math.floor(x / step) * step);
      const y0 = Math.min(LATTICE_ROWS - step, Math.floor(y / step) * step);
      const fx = (x - x0) / step;
      const fy = (y - y0) / step;
      const w = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy];
      const corners: NodeDay[] = [];
      let interior = 0;
      for (let c = 0; c < 4; c++) {
        const nx = x0 + (c & 1) * step;
        const ny = y0 + (c >> 1) * step;
        const day = source.day(level, nx, ny);
        if (!day) return null;
        corners.push(day);
        if (source.isInterior(level, nx, ny)) interior += w[c];
      }
      return { corners, w, share: smoothstep(Math.min(1, interior)) };
    };
    const mixAt = (corners: Float32Array[], w: number[], h: number) =>
      corners[0][h] * w[0] + corners[1][h] * w[1] + corners[2][h] * w[2] + corners[3][h] * w[3];
    /** A score of 0 means no snow. It ends the snow there, but does not lower the score next to it. */
    const mixQuality = (corners: Float32Array[], w: number[], h: number) => {
      const sum = mixAt(corners, w, h);
      if (!(sum > 0)) return sum;
      const share = w.reduce((a, wc, c) => a + (corners[c][h] > 0 ? wc : 0), 0);
      return share >= 0.5 ? sum / share : 0;
    };
    const mixValue = layer === 'snow-quality' ? mixQuality : mixAt;
    const inside = (x: number, y: number) => x >= 0 && y >= 0 && x <= LATTICE_COLS && y <= LATTICE_ROWS;

    return {
      values: (lng, lat) => {
        const out = new Float32Array(DAY_STEPS).fill(NaN);
        const { x, y } = lngLatToLattice(lng, lat);
        if (!inside(x, y)) return out;
        if (grid && gridValue && gridHours) {
          gridHours.forEach((i, h) => {
            if (i >= 0) out[h] = sampleField(grid, gridValue, i, lng, lat);
          });
        }
        for (const source of sources) {
          for (let l = source.coarsest; l <= source.finest; l++) {
            const cell = cellAt(source, x, y, l);
            if (!cell) continue;
            const corners = cell.corners.map((d) => d.values);
            for (let h = 0; h < DAY_STEPS; h++) {
              const v = mixValue(corners, cell.w, h);
              if (Number.isNaN(v)) continue;
              out[h] = Number.isNaN(out[h]) ? v : out[h] + (v - out[h]) * cell.share;
            }
          }
        }
        return out;
      },
      level: (lng, lat) => {
        const { x, y } = lngLatToLattice(lng, lat);
        if (!inside(x, y)) return 0;
        let level = 0;
        for (const source of sources) {
          for (let l = source.coarsest; l <= source.finest; l++) {
            const cell = cellAt(source, x, y, l);
            if (cell && (level === 0 || cell.share > 0)) level = l;
          }
        }
        return level;
      },
      windFrom: (lng, lat) => {
        const out = new Float32Array(DAY_STEPS * 2).fill(NaN);
        const { x, y } = lngLatToLattice(lng, lat);
        if (!inside(x, y)) return out;
        for (const source of sources) {
          for (let l = source.coarsest; l <= source.finest; l++) {
            const cell = cellAt(source, x, y, l);
            if (!cell) continue;
            const east = cell.corners.map((d) => d.east);
            const north = cell.corners.map((d) => d.north);
            for (let h = 0; h < DAY_STEPS; h++) {
              const e = mixAt(east, cell.w, h);
              const n = mixAt(north, cell.w, h);
              if (Number.isNaN(e) || Number.isNaN(n)) continue;
              const share = Number.isNaN(out[h * 2]) ? 1 : cell.share;
              out[h * 2] = share === 1 ? e : out[h * 2] + (e - out[h * 2]) * share;
              out[h * 2 + 1] = share === 1 ? n : out[h * 2 + 1] + (n - out[h * 2 + 1]) * share;
            }
          }
        }
        return out;
      },
    };
  }

  /** Arrows on a regular subset of forecast points in view. */
  windArrows(bbox: Bbox, time: string): GeoJsonFeatureCollection {
    const features: GeoJsonFeature[] = [];
    for (const p of nodesForView(bbox, levelForView(bbox, 140))) {
      const { lng, lat } = latticeToLngLat(p.x, p.y);
      const speed = this.sample('wind', lng, lat, time);
      const from = this.sampleWindFromDeg(lng, lat, time);
      if (!speed || from === null) continue;
      const kmh = Math.round(speed.value);
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [lng, lat] },
        // Reported direction is where wind comes from; the arrow points where it goes
        properties: { speed: kmh, bearing: (from + 180) % 360, label: `${kmh}` },
      });
    }
    return { type: 'FeatureCollection', features };
  }

  /**
   * Loads the forecast that a view needs for some days, coarse to fine, skipping everything already
   * held. `onPart` runs when a first, coarser part is there.
   */
  async ensureView(
    bbox: Bbox,
    center: [number, number],
    zoom: number,
    dates: string[] = [],
    onPart?: () => void
  ): Promise<EnsureResult> {
    const { files } = this;
    await files.refresh();
    if (dates.length === 0 || dates.some((d) => files.finestLevel(d) === null)) {
      return this.ensurePoints(bbox, center, zoom);
    }
    const ids = dates.map((d) => fileTilesForView(center, zoom, d, files.finestLevel(d)!));
    const before = files.getVersion();
    let complete = true;
    for (let part = 0; part < Math.max(...ids.map((sets) => sets.length)); part++) {
      const loaded = files.getVersion();
      complete = (await files.loadTiles(ids.flatMap((sets) => sets[part] ?? []))) && complete;
      if (files.getVersion() !== loaded) onPart?.();
    }
    const all = ids.flat(2);
    files.prune(all);
    if (files.getVersion() !== before) files.saveSoon(all);

    const gaps = await this.loadGaps(bbox, dates);
    return {
      complete: complete && gaps.complete,
      retryInMs: complete ? gaps.retryInMs : FILE_RETRY_MS,
    };
  }

  /** The models behind the files end near 16.5 degrees east. Beyond, single points fill in. */
  private async loadGaps(bbox: Bbox, dates: string[]): Promise<EnsureResult> {
    await this.restore();
    const m = 0.3;
    const step = 1 << (FINEST_LEVEL - COARSEST_FILE_LEVEL);
    const isCovered = (x: number, y: number) =>
      [0, 1, 2, 3].every((c) => {
        const nx = (c & 1 ? Math.ceil(x / step) : Math.floor(x / step)) * step;
        const ny = (c >> 1 ? Math.ceil(y / step) : Math.floor(y / step)) * step;
        return dates.every((d) => this.files.has(d, COARSEST_FILE_LEVEL, nx, ny));
      });
    const area: Bbox = [bbox[0] - m, bbox[1] - m, bbox[2] + m, bbox[3] + m];
    return this.load(nodesForView(area, GAP_LEVEL).filter((p) => !isCovered(p.x, p.y)));
  }

  /** Spacing of the forecast at a place, in km. */
  spacingKm(lng: number, lat: number, date: string): number {
    return levelSpacingKm(this.keptSampler('temp', date).level(lng, lat));
  }

  /** Snow heights as labels on a regular subset of forecast points in view. */
  snowLabels(bbox: Bbox, time: string): GeoJsonFeatureCollection {
    const features: GeoJsonFeature[] = [];
    for (const p of nodesForView(bbox, levelForView(bbox, 60))) {
      const { lng, lat } = latticeToLngLat(p.x, p.y);
      const snowCm = Math.round(this.sample('snow-height', lng, lat, time)?.value ?? 0);
      if (snowCm < 5) continue;
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [lng, lat] },
        properties: { label: `${snowCm} cm`, snowCm },
      });
    }
    return { type: 'FeatureCollection', features };
  }

  /** Snow heights for the mask of the avalanche layer, on lattice points and thus the same for every view. */
  snowGrid(bbox: Bbox, time: string): WorkerSnowGrid | null {
    const step = 1 << (FINEST_LEVEL - SNOW_MASK_LEVEL);
    const nodes = nodesForView(bbox, SNOW_MASK_LEVEL);
    if (nodes.length === 0) return null;
    const a = nodes[0];
    const b = nodes[nodes.length - 1];
    const cols = (b.x - a.x) / step + 1;
    const rows = (b.y - a.y) / step + 1;
    const snowDepthCm = new Float32Array(cols * rows);
    let known = false;
    for (let i = 0; i < nodes.length; i++) {
      const { lng, lat } = latticeToLngLat(nodes[i].x, nodes[i].y);
      const cm = this.sample('snow-height', lng, lat, time)?.value;
      if (cm !== undefined) known = true;
      // Without a forecast nothing is masked
      snowDepthCm[i] = cm ?? 1000;
    }
    if (!known) return null;
    const sw = latticeToLngLat(a.x, a.y);
    const ne = latticeToLngLat(b.x, b.y);
    return { bbox: [sw.lng, sw.lat, ne.lng, ne.lat], cols, rows, snowDepthCm };
  }

  /** The points a view needs when there are no files, for example in local development. */
  private async ensurePoints(bbox: Bbox, center: [number, number], zoom: number): Promise<EnsureResult> {
    await this.restore();
    const focus = focusBbox(bbox, center, zoom);
    const m = OVERVIEW_MARGIN_DEG;
    const nearby: Bbox = [bbox[0] - m, bbox[1] - m, bbox[2] + m, bbox[3] + m];
    const wanted = [
      ...nodesForView(nearby, OVERVIEW_LEVEL),
      ...(focus.every((v, i) => v === bbox[i])
        ? []
        : nodesForView(bbox, levelForView(bbox, MAX_SURROUND_NODES))),
      ...nodesForView(focus, levelForView(focus)),
    ];
    const result = await this.load(wanted);

    // The rest of the Alps follows only while the request limit leaves room for the next zoom
    const rest = nodesForView(ALPS_WEATHER_BBOX, OVERVIEW_LEVEL);
    if (result.complete && openMeteoWaitMs(rest.length + 2 * MAX_FOCUS_NODES) === 0) {
      await this.load([...wanted, ...rest]);
    }
    return result;
  }

  async prefetchPack(bbox: Bbox, packId: string): Promise<boolean> {
    if (await this.files.prefetchPack(bbox, packId).catch(() => false)) return true;
    await this.restore();
    const wanted = [
      ...nodesForView(ALPS_WEATHER_BBOX, OVERVIEW_LEVEL),
      ...nodesForView(bbox, levelForView(bbox)),
    ];
    const complete = await loadWithinLimit(() => this.load(wanted));
    await putKvRecord(
      `${KV_SURFACE_PACK_PREFIX}${packId}`,
      this.serialize(new Set(wanted.map((p) => nodeKey(p.x, p.y))))
    );
    return complete;
  }

  private async load(wanted: Array<{ x: number; y: number }>): Promise<EnsureResult> {
    const now = Date.now();
    const seen = new Set<number>();
    const missing = wanted.filter((p) => {
      const key = nodeKey(p.x, p.y);
      if (seen.has(key)) return false;
      seen.add(key);
      const node = this.nodes.get(key);
      return !node || now - node.fetchedAt >= REFRESH_AFTER_MS;
    });
    if (missing.length === 0) return { complete: true, retryInMs: null };
    if (!isDeviceOnline()) return { complete: false, retryInMs: null };

    const todo = missing.filter((p) => !this.inflight.has(nodeKey(p.x, p.y)));
    let retryInMs: number | null = todo.length < missing.length ? 1500 : null;
    let failed = false;

    for (let i = 0; i < todo.length && !failed; i += MAX_NODES_PER_REQUEST) {
      const batch = todo.slice(i, i + MAX_NODES_PER_REQUEST);
      const calls = weightedCalls(batch.length, HOURLY.length);
      const wait = openMeteoWaitMs(calls);
      if (wait > 0) {
        retryInMs = wait + 250;
        break;
      }
      recordOpenMeteoCalls(calls);
      try {
        await this.fetchBatch(batch);
      } catch (err) {
        failed = true;
        if (err instanceof Error && err.message.includes('HTTP 429')) {
          blockOpenMeteo();
          retryInMs = openMeteoWaitMs(1) + 250;
        }
      }
    }

    if (this.allowExpired !== failed) {
      this.allowExpired = failed;
      this.interior.clear();
      this.version += 1;
    }
    this.prune(seen);
    if (todo.length > 0 && !failed) {
      void putKvRecord(KV_PASSIVE_KEY, this.serialize());
    }
    if (failed && this.nodes.size === 0 && this.files.size === 0 && retryInMs === null) {
      throw new Error('Forecast unavailable');
    }
    return { complete: !failed && retryInMs === null, retryInMs };
  }

  private async fetchBatch(batch: Array<{ x: number; y: number }>): Promise<void> {
    const keys = batch.map((p) => nodeKey(p.x, p.y));
    for (const k of keys) this.inflight.add(k);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const coords = batch.map((p) => latticeToLngLat(p.x, p.y));
      const url =
        `${OPEN_METEO_URL}?latitude=${coords.map((c) => c.lat).join(',')}` +
        `&longitude=${coords.map((c) => c.lng).join(',')}` +
        `&hourly=${HOURLY.join(',')}&forecast_days=${FORECAST_DAYS}&timezone=auto`;
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
      const json = (await res.json()) as RawSurfaceResponse | RawSurfaceResponse[];
      const list = Array.isArray(json) ? json : [json];
      if (list.length !== batch.length) throw new Error('Open-Meteo returned a different point count');
      const fetchedAt = Date.now();
      list.forEach((raw, i) => {
        const node = parseSurfaceNode(raw, fetchedAt);
        if (node) this.putNode(batch[i].x, batch[i].y, node);
      });
    } finally {
      clearTimeout(timer);
      for (const k of keys) this.inflight.delete(k);
    }
  }

  /** Drops the longest-held detail first; never the overview or the current view. */
  private prune(keep: Set<number>): void {
    if (this.nodes.size <= MAX_STORED_NODES) return;
    for (const key of this.nodes.keys()) {
      if (this.nodes.size <= MAX_STORED_NODES) break;
      if (!keep.has(key)) this.nodes.delete(key);
    }
    this.interior.clear();
    this.version += 1;
  }

  private serialize(only?: Set<number>): StoredNodes {
    const keys = Array.from(this.nodes.keys()).filter((k) => !only || only.has(k));
    return { v: 1, keys, nodes: keys.map((k) => this.nodes.get(k)!) };
  }

  private restore(): Promise<void> {
    this.restored ??= (async () => {
      const packs = await listKvByPrefix<StoredNodes>(KV_SURFACE_PACK_PREFIX);
      const passive = await getKvRecord<StoredNodes>(KV_PASSIVE_KEY);
      for (const rec of [...packs.map((p) => p.value), passive]) {
        if (rec?.v !== 1 || rec.keys.length !== rec.nodes.length) continue;
        rec.keys.forEach((k, i) =>
          this.putNode(k % (LATTICE_COLS + 1), Math.floor(k / (LATTICE_COLS + 1)), rec.nodes[i])
        );
      }
    })().catch(() => {});
    return this.restored;
  }
}
