import { ALPS_WEATHER_BBOX } from '../config/alps';
import { isDeviceOnline } from '../platform/ios';
import type { GeoJsonFeature, GeoJsonFeatureCollection } from '../types';
import { getKvRecord, listKvByPrefix, putKvRecord } from './offline-store';
import {
  blockOpenMeteo,
  loadWithinLimit,
  openMeteoWaitMs,
  recordOpenMeteoCalls,
  weightedCalls,
} from './open-meteo-budget';

/**
 * Forecast store behind the temperature, precipitation and wind overlays.
 *
 * Forecast points sit on one fixed lattice over the Alps whose spacing halves at
 * every level, so each coarse point is also a point of all finer levels. Zooming
 * in only ever adds points between existing ones: a value that is already on the
 * map never moves or gets re-interpolated from a different grid.
 */
export type SurfaceLayerId = 'wind' | 'temp' | 'precip';
export const SURFACE_LAYERS: readonly SurfaceLayerId[] = ['wind', 'temp', 'precip'];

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

export const FINEST_LEVEL = 7;
export const OVERVIEW_LEVEL = 1;
const BASE_COLS = 8;
const BASE_ROWS = 5;
/** Lattice size in units of the finest level (~1 km). */
export const LATTICE_COLS = BASE_COLS << FINEST_LEVEL;
export const LATTICE_ROWS = BASE_ROWS << FINEST_LEVEL;

const MAX_FOCUS_NODES = 180;
/** Overview points are loaded this far beyond the view, so panning never shows a gap. */
const OVERVIEW_MARGIN_DEG = 1;
const MAX_SURROUND_NODES = 70;
const MAX_NODES_PER_REQUEST = 100;
const MAX_STORED_NODES = 1500;
const REFRESH_AFTER_MS = 60 * 60 * 1000;
const EXPIRE_AFTER_MS = 3 * 60 * 60 * 1000;
const FORECAST_DAYS = 5;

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
const SNOW_CM_PER_MM = 0.7;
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
  }
}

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

export interface SurfaceSample {
  /** Forecast value; for temperature, reduced to sea level (see LAPSE_C_PER_M). */
  value: number;
  /** Spacing level of the finest data used here. */
  level: number;
}

/** Every full hour of a day and the first one of the next, so that all of the day lies between two. */
export const DAY_STEPS = 25;

export interface DaySampler {
  /** `sample` for each step of the day. NaN where there is no forecast. */
  values(lng: number, lat: number): Float32Array;
  /**
   * The wind for each step as east and north parts of where it blows from, two numbers per step. Its
   * angle is that of `sampleWindFromDeg`, also between two steps. The length means nothing.
   */
  windFrom(lng: number, lat: number): Float32Array;
}

interface NodeDay {
  values: Float32Array;
  east: Float32Array;
  north: Float32Array;
}

export class SurfaceWeatherStore {
  private nodes = new Map<number, SurfaceNode>();
  private inflight = new Set<number>();
  private interior = new Map<number, boolean>();
  private hourIndex = new WeakMap<string[], Map<string, number>>();
  private version = 1;
  private parsed = { time: '', hour: '', nextHour: '', t: 0 };
  private restored: Promise<void> | null = null;
  /** Older forecasts are better than none once a refresh has failed. */
  private allowExpired = false;

  getVersion(): number {
    return this.version;
  }

  get size(): number {
    return this.nodes.size;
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

  /** Splits a time into its forecast hour and the share of the way to the next one. */
  private locate(times: string[], time: string): { i: number; next: number; t: number } | null {
    if (this.parsed.time !== time) {
      const minutes = Number(time.slice(14, 16)) + (Number(time.slice(17, 19)) || 0) / 60;
      const hour = time.slice(0, 13);
      // Read as UTC only to add an hour; these are local forecast times
      const nextHour = new Date(Date.parse(`${hour}:00Z`) + 3_600_000).toISOString().slice(0, 13);
      this.parsed = { time, hour, nextHour, t: minutes / 60 };
    }
    const { hour, nextHour, t } = this.parsed;
    const i = this.indexOfHour(times, hour);
    if (i < 0) return null;
    if (t === 0) return { i, next: i, t };
    // Only two neighbouring hours can be blended; across a gap there is no value
    return times[i + 1]?.startsWith(nextHour) ? { i, next: i + 1, t } : null;
  }

  private indexOfHour(times: string[], time: string): number {
    let map = this.hourIndex.get(times);
    if (!map) {
      map = new Map(times.map((t, i) => [t.slice(0, 13), i]));
      this.hourIndex.set(times, map);
    }
    return map.get(time.slice(0, 13)) ?? -1;
  }

  private nodeValue(layer: SurfaceField, x: number, y: number, time: string): number {
    const node = this.nodes.get(nodeKey(x, y));
    if (!this.usable(node)) return NaN;
    const at = this.locate(node.times, time);
    if (!at) return NaN;
    const series = seriesOf(node, layer);
    if (!series) return NaN;
    const value =
      at.t === 0 ? series[at.i] : series[at.i] + (series[at.next] - series[at.i]) * at.t;
    return layer === 'temp' ? value + LAPSE_C_PER_M * node.elevation : value;
  }

  /** True when all neighbours at this level exist, so the finer data may fully apply. */
  private isInterior(x: number, y: number, step: number): boolean {
    const key = nodeKey(x, y) * 1024 + step;
    let known = this.interior.get(key);
    if (known === undefined) {
      known = true;
      for (let dy = -step; dy <= step && known; dy += step) {
        for (let dx = -step; dx <= step; dx += step) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx > LATTICE_COLS || ny > LATTICE_ROWS) continue;
          if (!this.usable(this.nodes.get(nodeKey(nx, ny)))) {
            known = false;
            break;
          }
        }
      }
      this.interior.set(key, known);
    }
    return known;
  }

  /**
   * Forecast at a position from the finest points loaded there, fading into the
   * coarser level where a detailed area ends. Independent of the map zoom.
   */
  sample(layer: SurfaceField, lng: number, lat: number, time: string): SurfaceSample | null {
    const { x, y } = lngLatToLattice(lng, lat);
    if (x < 0 || y < 0 || x > LATTICE_COLS || y > LATTICE_ROWS) return null;

    let value = NaN;
    let level = 0;
    for (let l = OVERVIEW_LEVEL; l <= FINEST_LEVEL; l++) {
      const step = 1 << (FINEST_LEVEL - l);
      const x0 = Math.min(LATTICE_COLS - step, Math.floor(x / step) * step);
      const y0 = Math.min(LATTICE_ROWS - step, Math.floor(y / step) * step);
      const fx = (x - x0) / step;
      const fy = (y - y0) / step;
      const w = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy];
      let v = 0;
      let weight = 0;
      for (let c = 0; c < 4; c++) {
        const nx = x0 + (c & 1) * step;
        const ny = y0 + (c >> 1) * step;
        const nv = this.nodeValue(layer, nx, ny, time);
        if (Number.isNaN(nv)) {
          v = NaN;
          break;
        }
        v += nv * w[c];
        if (this.isInterior(nx, ny, step)) weight += w[c];
      }
      if (Number.isNaN(v)) continue;
      if (Number.isNaN(value)) {
        value = v;
        level = l;
      } else if (weight > 0) {
        value += (v - value) * smoothstep(Math.min(1, weight));
        level = l;
      }
    }
    return Number.isNaN(value) ? null : { value, level };
  }

  /** Reads a whole day at once, much faster than `sample` hour by hour. For one use, not to be kept. */
  daySampler(layer: SurfaceField, date: string): DaySampler {
    const start = Date.parse(`${date}T00:00Z`);
    const hours = Array.from({ length: DAY_STEPS }, (_, h) =>
      new Date(start + h * 3_600_000).toISOString().slice(0, 13)
    );
    const days = new Map<number, NodeDay | null>();
    const dayOf = (x: number, y: number): NodeDay | null => {
      const key = nodeKey(x, y);
      let day = days.get(key);
      if (day !== undefined) return day;
      const node = this.nodes.get(key);
      day = null;
      if (this.usable(node)) {
        const make = () => new Float32Array(DAY_STEPS).fill(NaN);
        day = { values: make(), east: make(), north: make() };
        const series = seriesOf(node, layer);
        const offset = layer === 'temp' ? LAPSE_C_PER_M * node.elevation : 0;
        for (let h = 0; h < DAY_STEPS; h++) {
          const i = this.indexOfHour(node.times, hours[h]);
          if (i < 0) continue;
          day.values[h] = series ? series[i] + offset : NaN;
          const rad = (node.windFromDeg[i] * Math.PI) / 180;
          const strength = node.windKmh[i] < 0.1 ? 0.1 : node.windKmh[i];
          day.east[h] = strength * Math.sin(rad);
          day.north[h] = strength * Math.cos(rad);
        }
      }
      days.set(key, day);
      return day;
    };

    /** The four points around a position at a level with their weights, or null where one is missing. */
    const cellAt = (x: number, y: number, level: number) => {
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
        const day = dayOf(nx, ny);
        if (!day) return null;
        corners.push(day);
        if (this.isInterior(nx, ny, step)) interior += w[c];
      }
      return { corners, w, interior };
    };
    const mixAt = (corners: Float32Array[], w: number[], h: number) =>
      corners[0][h] * w[0] + corners[1][h] * w[1] + corners[2][h] * w[2] + corners[3][h] * w[3];

    return {
      values: (lng, lat) => {
        const out = new Float32Array(DAY_STEPS).fill(NaN);
        const { x, y } = lngLatToLattice(lng, lat);
        if (x < 0 || y < 0 || x > LATTICE_COLS || y > LATTICE_ROWS) return out;
        for (let l = OVERVIEW_LEVEL; l <= FINEST_LEVEL; l++) {
          const cell = cellAt(x, y, l);
          if (!cell) continue;
          const corners = cell.corners.map((d) => d.values);
          const share = smoothstep(Math.min(1, cell.interior));
          for (let h = 0; h < DAY_STEPS; h++) {
            const v = mixAt(corners, cell.w, h);
            if (Number.isNaN(v)) continue;
            out[h] = Number.isNaN(out[h]) ? v : out[h] + (v - out[h]) * share;
          }
        }
        return out;
      },
      windFrom: (lng, lat) => {
        const out = new Float32Array(DAY_STEPS * 2).fill(NaN);
        const { x, y } = lngLatToLattice(lng, lat);
        if (x < 0 || y < 0 || x > LATTICE_COLS || y > LATTICE_ROWS) return out;
        for (let l = FINEST_LEVEL; l >= OVERVIEW_LEVEL; l--) {
          const cell = cellAt(x, y, l);
          if (!cell) continue;
          const east = cell.corners.map((d) => d.east);
          const north = cell.corners.map((d) => d.north);
          for (let h = 0; h < DAY_STEPS; h++) {
            if (!Number.isNaN(out[h * 2])) continue;
            out[h * 2] = mixAt(east, cell.w, h);
            out[h * 2 + 1] = mixAt(north, cell.w, h);
          }
        }
        return out;
      },
    };
  }

  /** Direction the wind blows from, averaged as a vector over the finest loaded cell. */
  sampleWindFromDeg(lng: number, lat: number, time: string): number | null {
    const { x, y } = lngLatToLattice(lng, lat);
    if (x < 0 || y < 0 || x > LATTICE_COLS || y > LATTICE_ROWS) return null;
    for (let l = FINEST_LEVEL; l >= OVERVIEW_LEVEL; l--) {
      const step = 1 << (FINEST_LEVEL - l);
      const x0 = Math.min(LATTICE_COLS - step, Math.floor(x / step) * step);
      const y0 = Math.min(LATTICE_ROWS - step, Math.floor(y / step) * step);
      const fx = (x - x0) / step;
      const fy = (y - y0) / step;
      let u = 0;
      let v = 0;
      let ok = true;
      for (let c = 0; c < 4 && ok; c++) {
        const node = this.nodes.get(nodeKey(x0 + (c & 1) * step, y0 + (c >> 1) * step));
        const at = this.usable(node) ? this.locate(node.times, time) : null;
        if (!at) {
          ok = false;
          break;
        }
        for (const [i, share] of at.t === 0 ? [[at.i, 1]] : [[at.i, 1 - at.t], [at.next, at.t]]) {
          const deg = node!.windFromDeg[i];
          const kmh = node!.windKmh[i];
          if (Number.isNaN(deg) || Number.isNaN(kmh)) {
            ok = false;
            break;
          }
          const w =
            (c & 1 ? fx : 1 - fx) * (c >> 1 ? fy : 1 - fy) * share * Math.max(0.1, kmh);
          u += w * Math.sin((deg * Math.PI) / 180);
          v += w * Math.cos((deg * Math.PI) / 180);
        }
      }
      if (ok) return ((Math.atan2(u, v) * 180) / Math.PI + 360) % 360;
    }
    return null;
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

  /** Loads the points a view needs, coarse to fine, skipping everything already held. */
  async ensureView(bbox: Bbox, center: [number, number], zoom: number): Promise<EnsureResult> {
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
    if (failed && this.nodes.size === 0 && retryInMs === null) {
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
