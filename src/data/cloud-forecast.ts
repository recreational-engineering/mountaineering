import { ALPS_WEATHER_BBOX, formatLocalDate } from '../config/alps';
import { isDeviceOnline } from '../platform/ios';
import type { WeatherGrid, WeatherGridPoint } from '../types';
import { ForecastFiles } from './forecast-files';
import type { SatelliteClouds, SatelliteDay } from './satellite-clouds';
import { buildCloudField, layersOfColumn, type CloudField, type CloudLayers } from './cloud-field';
import { getKvRecord, KV_CLOUD_PACK_PREFIX, listKvByPrefix, putKvRecord } from './offline-store';
import {
  blockOpenMeteo,
  loadWithinLimit,
  openMeteoWaitMs,
  recordOpenMeteoCalls,
  weightedCalls,
} from './open-meteo-budget';
import {
  FINEST_LEVEL as LATTICE_LEVEL,
  latticeToLngLat,
  LATTICE_COLS,
  nodesForView,
  type EnsureResult,
} from './surface-weather';
import { createTimeoutSignal, OPEN_METEO_URL, sampleField, STD_ATMOS_HEIGHTS_M } from './weather-grid';

type Bbox = [number, number, number, number];
type LatticePoint = { x: number; y: number };

/** Points about 50 km apart, loaded once for the whole Alps. */
export const OVERVIEW_LEVEL = 1;
/** Points about 3 km apart. The best forecast model for the Alps has 2 km. */
export const FINEST_CLOUD_LEVEL = 5;
const MAX_NODES_PER_REQUEST = 100;
const MAX_STORED_NODES = 1500;
const REFRESH_AFTER_MS = 60 * 60 * 1000;
const EXPIRE_AFTER_MS = 3 * 60 * 60 * 1000;
const KV_KEY = 'weather:cloud:v2';
/** A cloud file that failed to load is asked for again after this time. */
const FILE_RETRY_MS = 8000;
const NO_VALUE = 255;
/** A whole day (1.3 MB per hour), so that the time slider moves through it without rebuilding. */
const MAX_KEPT_FIELDS = 26;

/** Pressure levels with their altitude in the standard atmosphere. */
const LEVELS = [
  { hPa: 950, heightM: 540 },
  { hPa: 900, heightM: 990 },
  { hPa: 850, heightM: 1460 },
  { hPa: 800, heightM: 1950 },
  { hPa: 700, heightM: 3010 },
  { hPa: 600, heightM: 4200 },
  { hPa: 500, heightM: 5570 },
] as const;

/** Ten variables is the most that Open-Meteo counts as a single call per point. */
export const CLOUD_VARS = [
  'cloud_cover_low',
  'cloud_cover_mid',
  'cloud_cover_high',
  ...LEVELS.map((l) => `cloud_cover_${l.hPa}hPa`),
];

const BASE_COVER = ['cloud925', 'cloud850', 'cloud750', 'cloud700', 'cloud600', 'cloud500'] as const;
const BASE_HEIGHT = ['gh925', 'gh850', 'gh750', 'gh700', 'gh600', 'gh500'] as const;

export interface CloudNode {
  elevation: number;
  times: string[];
  /** One series per entry of CLOUD_VARS, in percent. NO_VALUE marks a gap. */
  cover: Uint8Array[];
  fetchedAt: number;
}

interface RawCloudResponse {
  elevation?: number | null;
  hourly?: { time?: string[] } & Record<string, Array<number | null> | string[] | undefined>;
}

interface StoredNodes {
  keys: number[];
  nodes: CloudNode[];
}

const nodeKey = (x: number, y: number) => y * (LATTICE_COLS + 1) + x;

export function parseCloudNode(raw: RawCloudResponse, fetchedAt: number): CloudNode | null {
  const times = raw.hourly?.time;
  if (!times || times.length === 0) return null;
  return {
    elevation: raw.elevation ?? 0,
    times,
    cover: CLOUD_VARS.map((name) => {
      const values = raw.hourly![name] as Array<number | null> | undefined;
      return Uint8Array.from(times, (_, i) => {
        const v = values?.[i];
        return typeof v === 'number' ? Math.max(0, Math.min(100, Math.round(v))) : NO_VALUE;
      });
    }),
    fetchedAt,
  };
}

/**
 * Points for a camera position, most important first. They depend on the map centre and the zoom
 * step alone: tilting or turning the map can therefore never load anything or change a cloud.
 */
export function cloudNodesForView(center: [number, number], zoom: number): LatticePoint[][] {
  const step = Math.max(7, Math.min(FINEST_CLOUD_LEVEL + 6, Math.round(zoom)));
  const around = (z: number, level: number) => {
    // Wider than most screens, so that a small pan shows nothing new
    const halfLng = (360 / (512 * 2 ** z)) * 800;
    const halfLat = halfLng * 0.45;
    const [w, s, e, n] = ALPS_WEATHER_BBOX;
    const box: Bbox = [
      Math.max(w, center[0] - halfLng),
      Math.max(s, center[1] - halfLat),
      Math.min(e, center[0] + halfLng),
      Math.min(n, center[1] + halfLat),
    ];
    return box[0] < box[2] && box[1] < box[3] ? nodesForView(box, level) : [];
  };
  const level = step - 6;
  // The coarse grid of the other layers fills in until the overview is there
  const sets = [nodesForView(ALPS_WEATHER_BBOX, OVERVIEW_LEVEL)];
  if (level > OVERVIEW_LEVEL) sets.unshift(around(step, level));
  // Towards the horizon of a tilted view the points may be further apart
  if (level - 2 > OVERVIEW_LEVEL) sets.push(around(step - 2, level - 2));
  return sets;
}

/**
 * The forecast behind the clouds. Points lie on one fixed lattice, the coarse ones for the whole
 * Alps and finer ones where the user has been. A finer point only refines its own surroundings, so
 * clouds that are already on the map stay as they are while the map moves on.
 */
export class CloudForecastStore {
  private nodes = new Map<number, CloudNode>();
  private inflight = new Set<number>();
  private hourIndex = new WeakMap<string[], Map<string, number>>();
  private restored: Promise<void> | null = null;
  private failed = false;
  private stale = false;
  private version = 1;
  private cache: { base: WeatherGrid | null; version: number; fields: Map<string, CloudField> } | null = null;

  /** Without satellite pictures every hour shows the forecast. */
  constructor(
    private readonly files = new ForecastFiles(),
    private readonly satellite: SatelliteClouds | null = null
  ) {}

  getVersion(): number {
    return this.forecastVersion() + (this.satellite?.getVersion() ?? 0);
  }

  /** Which hours of a day show clouds from the satellite instead of the forecast. */
  satelliteDay(date: string): SatelliteDay | null {
    return this.satellite?.dayOf(date) ?? null;
  }

  private forecastVersion(): number {
    return this.version + this.files.getCloudVersion();
  }

  /** Whether the published files hold the clouds of a day. They are the same at every zoom. */
  hasFiles(date: string): boolean {
    return this.files.cloudColumns(date, 0) !== null;
  }

  /** Loads everything again with the next view. The clouds stay up until it arrives. */
  invalidate(): void {
    this.stale = true;
  }

  putNode(x: number, y: number, node: CloudNode): void {
    const key = nodeKey(x, y);
    const existing = this.nodes.get(key);
    if (existing && existing.fetchedAt >= node.fetchedAt) return;
    this.nodes.delete(key);
    this.nodes.set(key, node);
    this.version += 1;
  }

  /** The clouds at a forecast hour (`YYYY-MM-DDTHH`...). The same object as long as nothing new arrived. */
  getField(base: WeatherGrid | null, time: string): CloudField {
    const forecast = this.forecastField(base, time);
    return this.satellite?.apply(forecast, time.slice(0, 13)) ?? forecast;
  }

  private forecastField(base: WeatherGrid | null, time: string): CloudField {
    const version = this.forecastVersion();
    if (this.cache?.base !== base || this.cache.version !== version) {
      this.cache = { base, version, fields: new Map() };
    }
    const { fields } = this.cache;
    const hour = time.slice(0, 13);
    const field = fields.get(hour) ?? this.build(base, hour);
    // Most recently used last
    fields.delete(hour);
    fields.set(hour, field);
    if (fields.size > MAX_KEPT_FIELDS) fields.delete(fields.keys().next().value!);
    return field;
  }

  private indexOfHour(times: string[], hour: string): number {
    let map = this.hourIndex.get(times);
    if (!map) {
      map = new Map(times.map((t, i) => [t.slice(0, 13), i]));
      this.hourIndex.set(times, map);
    }
    return map.get(hour) ?? -1;
  }

  private build(base: WeatherGrid | null, hour: string): CloudField {
    const column = this.files.cloudColumns(hour.slice(0, 10), Number(hour.slice(11, 13)));
    if (column) {
      return buildCloudField([
        {
          step: 1,
          at: (col, row) => {
            const forecast = column(col, row);
            return forecast && layersOfColumn(forecast);
          },
        },
      ]);
    }
    if (!base) throw new Error(`No cloud forecast for ${hour}`);
    const baseIdx = Math.max(0, this.indexOfHour(base.times, hour));
    const fromBase = (pick: (pt: WeatherGridPoint) => Float32Array, x: number, y: number) => {
      const { lng, lat } = latticeToLngLat(x, y);
      return sampleField(base, pick, baseIdx, lng, lat);
    };
    // The level heights vary little over the Alps, so the coarse grid is enough for them
    const heightOffsets = (x: number, y: number) =>
      BASE_HEIGHT.map((key, i) => {
        const h = fromBase((p) => p[key], x, y);
        return h > 0 ? h - STD_ATMOS_HEIGHTS_M[i] : 0;
      });
    const offsetGrid = new Map<number, number[]>();
    const offsetsNear = (x: number, y: number) => {
      const step = 1 << (LATTICE_LEVEL - OVERVIEW_LEVEL);
      const nx = Math.round(x / step) * step;
      const ny = Math.round(y / step) * step;
      const key = nodeKey(nx, ny);
      let known = offsetGrid.get(key);
      if (!known) offsetGrid.set(key, (known = heightOffsets(nx, ny)));
      return known;
    };

    const baseLayers = (x: number, y: number): CloudLayers => {
      const pct = (pick: (pt: WeatherGridPoint) => Float32Array) => fromBase(pick, x, y) / 100;
      const { lng, lat } = latticeToLngLat(x, y);
      const offsets = offsetsNear(x, y);
      return layersOfColumn({
        low: pct((p) => p.cloudLow),
        mid: pct((p) => p.cloudMid),
        high: pct((p) => p.cloudHigh),
        levelCover: BASE_COVER.map((key) => pct((p) => p[key])),
        levelHeightM: STD_ATMOS_HEIGHTS_M.map((h, i) => h + offsets[i]),
        elevationM: nearestElevation(base, lng, lat),
      });
    };

    const now = Date.now();
    const keepOld = this.failed || !isDeviceOnline();
    const nodeLayers = (x: number, y: number): CloudLayers | null => {
      const node = this.nodes.get(nodeKey(x, y));
      if (!node || (!keepOld && now - node.fetchedAt >= EXPIRE_AFTER_MS)) return null;
      const h = this.indexOfHour(node.times, hour);
      if (h < 0) return null;
      const cover = node.cover.map((s) => (s[h] === NO_VALUE ? NaN : s[h] / 100));
      // Without the amounts there is nothing better here than the coarser forecast
      if (Number.isNaN(cover[0]) && Number.isNaN(cover[1]) && Number.isNaN(cover[2])) return null;
      const offsets = offsetsNear(x, y);
      return layersOfColumn({
        low: cover[0],
        mid: cover[1],
        high: cover[2],
        levelCover: cover.slice(3),
        levelHeightM: LEVELS.map((l) => l.heightM + offsetAt(offsets, l.heightM)),
        elevationM: node.elevation,
      });
    };

    const unit = 1 << (LATTICE_LEVEL - FINEST_CLOUD_LEVEL);
    const levels = [];
    for (let level = OVERVIEW_LEVEL; level <= FINEST_CLOUD_LEVEL; level++) {
      levels.push({
        step: 1 << (FINEST_CLOUD_LEVEL - level),
        at: (col: number, row: number) =>
          nodeLayers(col * unit, row * unit) ??
          (level === OVERVIEW_LEVEL ? baseLayers(col * unit, row * unit) : null),
      });
    }
    return buildCloudField(levels);
  }

  /**
   * Loads the clouds of some days. Where there are no files for them, loads the points for a camera
   * position instead, skipping everything already held. The satellite pictures come after that,
   * and `onArrival` tells each time that there is something new to draw.
   */
  async ensureView(
    center: [number, number],
    zoom: number,
    dates: string[] = [],
    shownHour?: number,
    onArrival: () => void = () => {}
  ): Promise<EnsureResult> {
    let hasForecast = false;
    const pictures = this.satellite?.load(dates, shownHour, () => {
      if (hasForecast) onArrival();
    });
    const result = await this.ensureForecast(center, zoom, dates);
    hasForecast = true;
    onArrival();
    await pictures;
    return result;
  }

  private async ensureForecast(center: [number, number], zoom: number, dates: string[]): Promise<EnsureResult> {
    await this.files.refresh();
    if (dates.length > 0 && dates.every((d) => this.files.finestLevel(d) !== null)) {
      this.files.keepClouds(dates.length);
      let complete = true;
      for (const date of dates) complete = (await this.files.loadClouds(date)) && complete;
      return { complete, retryInMs: complete ? null : FILE_RETRY_MS };
    }
    await this.restore();
    if (this.stale) {
      this.stale = false;
      for (const node of this.nodes.values()) node.fetchedAt = Math.min(node.fetchedAt, Date.now() - REFRESH_AFTER_MS);
    }
    return this.load(cloudNodesForView(center, zoom).flat());
  }

  /** Stores the points of an offline area together with its overview. */
  async prefetchPack(bbox: Bbox, packId: string): Promise<boolean> {
    // The files of the area, clouds included, are stored together with the other overlays
    await this.files.refresh();
    await this.satellite?.load([formatLocalDate(new Date())]);
    if (this.files.hasForecast()) return true;
    await this.restore();
    let level = FINEST_CLOUD_LEVEL;
    while (level > OVERVIEW_LEVEL && nodesForView(bbox, level).length > 200) level--;
    const wanted = [
      ...nodesForView(ALPS_WEATHER_BBOX, OVERVIEW_LEVEL),
      ...nodesForView(bbox, level),
    ];
    const complete = await loadWithinLimit(() => this.load(wanted));
    await putKvRecord(
      `${KV_CLOUD_PACK_PREFIX}${packId}`,
      this.serialize(new Set(wanted.map((p) => nodeKey(p.x, p.y))))
    );
    return complete;
  }

  private async load(wanted: LatticePoint[]): Promise<EnsureResult> {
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
    let loaded = false;
    for (let i = 0; i < todo.length && !failed; i += MAX_NODES_PER_REQUEST) {
      const batch = todo.slice(i, i + MAX_NODES_PER_REQUEST);
      const calls = weightedCalls(batch.length, CLOUD_VARS.length);
      const wait = openMeteoWaitMs(calls);
      if (wait > 0) {
        retryInMs = wait + 250;
        break;
      }
      recordOpenMeteoCalls(calls);
      try {
        await this.fetchBatch(batch);
        loaded = true;
      } catch (err) {
        failed = true;
        console.warn('[clouds] forecast request failed:', err);
        if (err instanceof Error && err.message.includes('HTTP 429')) blockOpenMeteo();
      }
    }

    if ((loaded || failed) && this.failed !== failed) {
      this.failed = failed;
      this.version += 1;
    }
    if (loaded) {
      this.prune(seen);
      void putKvRecord(KV_KEY, this.serialize());
    }
    return { complete: !failed && retryInMs === null, retryInMs: failed ? null : retryInMs };
  }

  private async fetchBatch(batch: LatticePoint[]): Promise<void> {
    const keys = batch.map((p) => nodeKey(p.x, p.y));
    for (const k of keys) this.inflight.add(k);
    const timeout = createTimeoutSignal(15_000);
    try {
      const coords = batch.map((p) => latticeToLngLat(p.x, p.y));
      const url =
        `${OPEN_METEO_URL}?latitude=${coords.map((c) => c.lat).join(',')}` +
        `&longitude=${coords.map((c) => c.lng).join(',')}` +
        `&hourly=${CLOUD_VARS.join(',')}&forecast_days=5&timezone=auto`;
      const res = await fetch(url, { signal: timeout.signal });
      if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
      const json = (await res.json()) as RawCloudResponse | RawCloudResponse[];
      const list = Array.isArray(json) ? json : [json];
      if (list.length !== batch.length) throw new Error('Open-Meteo returned a different point count');
      const fetchedAt = Date.now();
      list.forEach((raw, i) => {
        const node = parseCloudNode(raw, fetchedAt);
        if (node) this.putNode(batch[i].x, batch[i].y, node);
      });
    } finally {
      timeout.cleanup();
      for (const k of keys) this.inflight.delete(k);
    }
  }

  /** Drops the longest-held detail first; never the overview or the current view. */
  private prune(keep: Set<number>): void {
    for (const key of this.nodes.keys()) {
      if (this.nodes.size <= MAX_STORED_NODES) break;
      if (keep.has(key)) continue;
      this.nodes.delete(key);
      this.version += 1;
    }
  }

  private serialize(only?: Set<number>): StoredNodes {
    const keys = Array.from(this.nodes.keys()).filter((k) => !only || only.has(k));
    return { keys, nodes: keys.map((k) => this.nodes.get(k)!) };
  }

  private restore(): Promise<void> {
    this.restored ??= (async () => {
      const packs = await listKvByPrefix<StoredNodes>(KV_CLOUD_PACK_PREFIX);
      const passive = await getKvRecord<StoredNodes>(KV_KEY);
      for (const rec of [...packs.map((p) => p.value), passive]) {
        rec?.keys.forEach((k, i) =>
          this.putNode(k % (LATTICE_COLS + 1), Math.floor(k / (LATTICE_COLS + 1)), rec.nodes[i])
        );
      }
    })().catch(() => {});
    return this.restored;
  }
}

/** Offset from the standard atmosphere at a height, between those of the levels around it. */
function offsetAt(offsets: number[], heightM: number): number {
  const std = STD_ATMOS_HEIGHTS_M;
  if (heightM <= std[0]) return offsets[0];
  for (let i = 1; i < std.length; i++) {
    if (heightM <= std[i]) {
      const t = (heightM - std[i - 1]) / (std[i] - std[i - 1]);
      return offsets[i - 1] + (offsets[i] - offsets[i - 1]) * t;
    }
  }
  return offsets[offsets.length - 1];
}

function nearestElevation(grid: WeatherGrid, lng: number, lat: number): number {
  const [w, s, e, n] = grid.bbox;
  const col = Math.round(((lng - w) / (e - w)) * (grid.cols - 1));
  const row = Math.round(((lat - s) / (n - s)) * (grid.rows - 1));
  const c = Math.max(0, Math.min(grid.cols - 1, col));
  const r = Math.max(0, Math.min(grid.rows - 1, row));
  return grid.points[r * grid.cols + c]?.elevation ?? 0;
}
