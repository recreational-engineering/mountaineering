import { ALPS_WEATHER_BBOX } from '../config/alps';
import { isDeviceOnline } from '../platform/ios';
import { FINEST_LEVEL, LATTICE_COLS, LATTICE_ROWS } from './lattice';
import { getKvRecord, KV_FILE_PACK_PREFIX, listKvByPrefix, putKvRecord } from './offline-store';

/**
 * Reads the 1-2 km forecast that `scripts/build-forecast-files.py` prepares for every publication
 * of the app. It covers the Alps on the same lattice as the forecast points in `surface-weather.ts`.
 * A coarser level holds averages of the finer one, so zooming never shows other data, only less or
 * more detail of the same.
 */

type Bbox = [number, number, number, number];

/** Every full hour of a day and the first one of the next, so that all of the day lies between two. */
export const FILE_STEPS = 25;
const FILE_VERSION = 4;
/** Version 2 has no new snow and version 3 no share of snow. Areas downloaded with them keep the rest. */
const OLDEST_STORED_VERSION = 2;
const TILE = 32;
export const COARSEST_FILE_LEVEL = 2;
/** Values per tile in version 4, 3 and 2. */
const PLANES = [12, 11, 9];
const tileBytes = (planes: number) => 2 + planes * FILE_STEPS * TILE * TILE;

/** Order of the values in a tile, with the number that a stored code stands for. */
const water = (c: number) => (c <= 100 ? c / 10 : 10 + (c - 100) / 2);
const DECODE = {
  water: { plane: 1, value: water },
  speed: { plane: 2, value: (c: number) => c / 2 },
  /** Degrees that the wind comes from. */
  direction: { plane: 3, value: (c: number) => c * 1.5 },
  cloud: { plane: 4, value: (c: number) => c },
  snow: { plane: 5, value: water },
  /** Share of the surroundings where lightning can occur, 0 to 1. */
  lightning: { plane: 6, value: (c: number) => c / 100 },
  /** Snow height in cm. */
  depth: { plane: 7, value: (c: number) => (c / 10) ** 2 },
  quality: { plane: 8, value: (c: number) => c / 2 },
  /** Snow that fell in the 24 and 72 hours before, in cm. */
  fresh24: { plane: 9, value: (c: number) => (c / 10) ** 2 },
  fresh72: { plane: 10, value: (c: number) => (c / 10) ** 2 },
  /** Share of any precipitation that falls as snow at the ground, 0 to 1. Also known in dry hours. */
  snowShare: { plane: 11, value: (c: number) => c / 100 },
} as const;
const TABLES = Object.fromEntries(
  Object.entries(DECODE).map(([name, { value }]) => [
    name,
    Float32Array.from({ length: 256 }, (_, code) => (code === 0 ? NaN : value(code - 1))),
  ])
) as Record<keyof typeof DECODE, Float32Array>;

export type FileValue = 'seaLevelTemp' | keyof typeof DECODE;

/** Raster of the cloud file: level 5 for the amounts, level 4 for the altitudes. */
export const CLOUD_FILE_COLS = LATTICE_COLS / 4 + 1;
export const CLOUD_FILE_ROWS = LATTICE_ROWS / 4 + 1;
const ALT_COLS = LATTICE_COLS / 8 + 1;
const ALT_ROWS = LATTICE_ROWS / 8 + 1;
/** Pressure levels of the cloud file as altitudes in the standard atmosphere. */
const ALTITUDES_M = [540, 990, 1460, 1950, 3010, 4200, 5570];
const CLOUD_BYTES =
  CLOUD_FILE_COLS * CLOUD_FILE_ROWS * (1 + 3 * FILE_STEPS) +
  ALT_COLS * ALT_ROWS * 2 * ALTITUDES_M.length * FILE_STEPS;

/** The files are published every 3 hours. Much older ones mean that this has stopped. */
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const CHECK_INDEX_MS = 10 * 60 * 1000;
const RETRY_INDEX_MS = 60 * 1000;
const PARALLEL = 10;
/** About 230 KB each. */
const MAX_KEPT_TILES = 160;
const KV_KEY = 'weather:files';
/** The files of the last view are saved once it has been quiet for this long. */
const SAVE_AFTER_MS = 4000;

export interface FileIndex {
  v: number;
  createdAt: string;
  days: Array<{ date: string; finest: number }>;
}

export interface FileTileId {
  date: string;
  level: number;
  x: number;
  y: number;
}

/** What an offline copy holds: files as they are on the server. */
interface StoredForecastFiles {
  index: FileIndex;
  files: Array<[string, Uint8Array]>;
}

/** Forecast of a column for the clouds, as `layersOfColumn` takes it. */
export interface CloudFileColumn {
  low: number;
  mid: number;
  high: number;
  levelCover: number[];
  levelHeightM: number[];
  elevationM: number;
}

export type FetchFile = (path: string) => Promise<ArrayBuffer>;

const keyOf = (t: FileTileId) => `${t.date}/${t.level}/${t.x}/${t.y}.bin`;
const cloudKey = (date: string) => `${date}/clouds.bin`;

const fetchFromSite: FetchFile = async (path) => {
  const res = await fetch(`${import.meta.env.BASE_URL}forecast/${path}`, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Forecast file HTTP ${res.status}`);
  return res.arrayBuffer();
};

async function unzip(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Response(data as BodyInit).body!.pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Hours are stored as differences to the hour before. */
function undoDifferences(bytes: Uint8Array, offset: number, planes: number, points: number): void {
  for (let p = 0; p < planes; p++) {
    const start = offset + p * FILE_STEPS * points;
    for (let i = start + points; i < start + FILE_STEPS * points; i++) bytes[i] += bytes[i - points];
  }
}

/**
 * Finest level a zoom needs so that two points are at most about 4 pixels apart. From zoom 8 on it
 * is always the finest one, so zooming changes nothing at all there.
 */
export function fileLevelForZoom(zoom: number): number {
  return Math.max(COARSEST_FILE_LEVEL, Math.min(FINEST_LEVEL, Math.floor(zoom) - 1));
}

/** The tiles of a level that cover an area. */
export function tilesIn(bbox: Bbox, date: string, level: number): FileTileId[] {
  const [w, s, e, n] = ALPS_WEATHER_BBOX;
  const step = 1 << (FINEST_LEVEL - level);
  const cols = LATTICE_COLS / step;
  const rows = LATTICE_ROWS / step;
  // One point more on each side, so that the edges can blend
  const range = (from: number, to: number, count: number) => [
    Math.max(0, Math.floor((Math.floor(from * count) - 1) / TILE)),
    Math.min(Math.floor(count / TILE), Math.floor((Math.ceil(to * count) + 1) / TILE)),
  ];
  const [x0, x1] = range((bbox[0] - w) / (e - w), (bbox[2] - w) / (e - w), cols);
  const [y0, y1] = range((bbox[1] - s) / (n - s), (bbox[3] - s) / (n - s), rows);
  const out: FileTileId[] = [];
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) out.push({ date, level, x, y });
  }
  return out;
}

/** Pixels to load around the centre: wider than the screen, so that a small pan shows nothing new. */
function reachPx(): number {
  const { innerWidth = 1600, innerHeight = 900 } = globalThis as { innerWidth?: number; innerHeight?: number };
  return Math.min(800, Math.max(innerWidth, innerHeight) * 0.75);
}

/**
 * Tiles for a camera position, coarse ones first. They depend on the map centre and the zoom step
 * alone, so tilting or turning the map loads nothing.
 */
export function fileTilesForView(center: [number, number], zoom: number, date: string, finest: number): FileTileId[][] {
  const around = (z: number, level: number) => {
    const halfLng = (360 / (512 * 2 ** z)) * reachPx();
    const halfLat = halfLng * 0.5;
    return tilesIn([center[0] - halfLng, center[1] - halfLat, center[0] + halfLng, center[1] + halfLat], date, level);
  };
  const wanted = fileLevelForZoom(zoom);
  const level = Math.min(finest, wanted);
  const step = Math.max(wanted + 1, Math.floor(zoom));
  const sets = [tilesIn(ALPS_WEATHER_BBOX, date, COARSEST_FILE_LEVEL)];
  // Towards the horizon of a tilted view the points may be further apart
  if (level - 2 > COARSEST_FILE_LEVEL) sets.push(around(step - 2, level - 2));
  if (level > COARSEST_FILE_LEVEL) sets.push(around(step, level));
  return sets;
}

export class ForecastFiles {
  private index: FileIndex | null = null;
  private nextCheck = 0;
  private settled = false;
  private checking: Promise<void> | null = null;
  private readonly tiles = new Map<string, { createdAt: string; packed: Uint8Array; bytes: Uint8Array; base: number }>();
  private readonly cloudDays = new Map<string, { createdAt: string; packed: Uint8Array; bytes: Uint8Array }>();
  private keptCloudDays = 2;
  private readonly inflight = new Map<string, Promise<boolean>>();
  /** Offline copies by path, still compressed. */
  private readonly stored = new Map<string, Uint8Array>();
  private storedIndex: FileIndex | null = null;
  private restored: Promise<void> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private version = 1;
  private cloudVersion = 1;

  constructor(private readonly fetchFile: FetchFile = fetchFromSite) {}

  getVersion(): number {
    return this.version;
  }

  /** When the forecast was made. It changes with every new one. */
  getCreatedAt(): string | null {
    return this.index?.createdAt ?? null;
  }

  getCloudVersion(): number {
    return this.cloudVersion;
  }

  get size(): number {
    return this.tiles.size;
  }

  /** Finest level of a day, or null where the files do not cover it. */
  finestLevel(date: string): number | null {
    if (!this.index) return null;
    if (isDeviceOnline() && Date.now() - Date.parse(this.index.createdAt) > STALE_AFTER_MS) return null;
    return this.index.days.find((d) => d.date === date)?.finest ?? null;
  }

  /** False until it is known whether there are files for a day, and until its overview is loaded. */
  isReady(date: string): boolean {
    return this.settled && this.hasOverview(date);
  }

  private hasOverview(date: string): boolean {
    return this.finestLevel(date) === null || this.tiles.has(`${date}/${COARSEST_FILE_LEVEL}/0/0.bin`);
  }

  /** Looks for a newer forecast now and then. */
  async refresh(): Promise<void> {
    this.restored ??= this.restore();
    await this.restored;
    if (Date.now() < this.nextCheck) return;
    this.checking ??= (async () => {
      try {
        if (typeof DecompressionStream === 'undefined') throw new Error('No gzip support');
        const json = new TextDecoder().decode(await this.fetchFile(`index.json?t=${Date.now()}`));
        const index = JSON.parse(json) as FileIndex;
        if (!(index.v >= OLDEST_STORED_VERSION && index.v <= FILE_VERSION)) throw new Error(`Forecast files have version ${index.v}`);
        this.index = index;
        this.nextCheck = Date.now() + CHECK_INDEX_MS;
      } catch (err) {
        console.warn('[forecast] no prepared forecast:', err);
        this.index ??= this.storedIndex;
        this.nextCheck = Date.now() + RETRY_INDEX_MS;
      }
      this.checking = null;
      this.settled = true;
    })();
    await this.checking;
  }

  /** Loads tiles that are missing or older than the index. True once all of them are there. */
  async loadTiles(ids: FileTileId[]): Promise<boolean> {
    return this.loadAll(ids.map(keyOf), async (key, createdAt) => {
      const { packed, bytes } = await this.open(key, createdAt, PLANES.map(tileBytes));
      const base = new DataView(bytes.buffer, bytes.byteOffset).getInt16(0, true) / 10;
      undoDifferences(bytes, 2, PLANES.find((planes) => bytes.length === tileBytes(planes))!, TILE * TILE);
      this.tiles.delete(key);
      this.tiles.set(key, { createdAt, packed, bytes, base });
      this.version += 1;
    }, (key) => this.tiles.get(key)?.createdAt);
  }

  /** Room for the clouds of that many days, at 5 MB each. */
  keepClouds(days: number): void {
    this.keptCloudDays = Math.max(2, days);
  }

  hasForecast(): boolean {
    return this.index?.days.some((d) => this.finestLevel(d.date) !== null) ?? false;
  }

  async loadClouds(date: string): Promise<boolean> {
    if (this.finestLevel(date) === null) return false;
    const ok = await this.loadAll([cloudKey(date)], async (key, createdAt) => {
      const { packed, bytes } = await this.open(key, createdAt, [CLOUD_BYTES]);
      const points = CLOUD_FILE_COLS * CLOUD_FILE_ROWS;
      undoDifferences(bytes, points, 3, points);
      undoDifferences(bytes, points * (1 + 3 * FILE_STEPS), 2 * ALTITUDES_M.length, ALT_COLS * ALT_ROWS);
      this.cloudDays.delete(date);
      this.cloudDays.set(date, { createdAt, packed, bytes });
      while (this.cloudDays.size > this.keptCloudDays) this.cloudDays.delete(this.cloudDays.keys().next().value!);
      this.cloudVersion += 1;
    }, () => this.cloudDays.get(date)?.createdAt);
    return ok;
  }

  private async loadAll(
    keys: string[],
    load: (key: string, createdAt: string) => Promise<void>,
    held: (key: string) => string | undefined
  ): Promise<boolean> {
    const createdAt = this.index?.createdAt;
    if (!createdAt) return false;
    const todo = keys.filter((key) => held(key) !== createdAt);
    const jobs: Promise<boolean>[] = [];
    let next = 0;
    const work = async () => {
      while (next < todo.length) {
        const key = todo[next++];
        let job = this.inflight.get(key);
        if (!job) {
          job = load(key, createdAt).then(
            () => true,
            (err) => {
              console.warn(`[forecast] ${key} failed:`, err);
              // An older copy still counts
              return held(key) !== undefined;
            }
          );
          this.inflight.set(key, job);
          void job.then(() => this.inflight.delete(key));
        }
        jobs.push(job);
        await job;
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, work));
    return (await Promise.all(jobs)).every(Boolean);
  }

  private async open(key: string, createdAt: string, lengths: number[]): Promise<{ packed: Uint8Array; bytes: Uint8Array }> {
    let packed: Uint8Array | undefined;
    try {
      // The address changes with every forecast, so no cache can mix two of them
      if (isDeviceOnline()) packed = new Uint8Array(await this.fetchFile(`${key}?v=${Date.parse(createdAt)}`));
    } catch (err) {
      if (!this.stored.has(key)) throw err;
    }
    packed ??= this.stored.get(key);
    if (!packed) throw new Error('Not available offline');
    const bytes = await unzip(packed);
    if (!lengths.includes(bytes.length)) throw new Error(`Unexpected size ${bytes.length}`);
    return { packed, bytes };
  }

  /** Drops the longest-held tiles, never those of the current view. */
  prune(keep: FileTileId[]): void {
    const wanted = new Set(keep.map(keyOf));
    let spare = this.tiles.size - wanted.size - MAX_KEPT_TILES;
    for (const key of this.tiles.keys()) {
      if (spare <= 0) return;
      if (wanted.has(key)) continue;
      this.tiles.delete(key);
      this.version += 1;
      spare--;
    }
  }

  /** The tile and the place in it of a lattice point (in units of the finest level). */
  private find(date: string, level: number, x: number, y: number) {
    const step = 1 << (FINEST_LEVEL - level);
    const col = x / step;
    const row = y / step;
    const tile = this.tiles.get(`${date}/${level}/${Math.floor(col / TILE)}/${Math.floor(row / TILE)}.bin`);
    return tile ? { tile, at: 2 + (row % TILE) * TILE + (col % TILE) } : null;
  }

  has(date: string, level: number, x: number, y: number): boolean {
    const found = this.find(date, level, x, y);
    return found !== null && found.tile.bytes[found.at] !== 0;
  }

  /** The hours of a day at a lattice point, or null where the files have nothing. */
  read(value: FileValue, date: string, level: number, x: number, y: number): Float32Array | null {
    const found = this.find(date, level, x, y);
    if (!found || found.tile.bytes[found.at] === 0) return null;
    const { tile, at } = found;
    const out = new Float32Array(FILE_STEPS);
    const plane = value === 'seaLevelTemp' ? 0 : DECODE[value].plane;
    const table = value === 'seaLevelTemp' ? null : TABLES[value];
    for (let h = 0; h < FILE_STEPS; h++) {
      const code = tile.bytes[at + (plane * FILE_STEPS + h) * TILE * TILE] ?? 0;
      out[h] = table ? table[code] : code === 0 ? NaN : tile.base + (code - 1) * 0.2;
    }
    return out;
  }

  /** Reads the clouds of an hour (0 to 24), or null while that day is not loaded. */
  cloudColumns(date: string, hour: number): ((col: number, row: number) => CloudFileColumn | null) | null {
    const bytes = this.cloudDays.get(date)?.bytes;
    if (!bytes || this.finestLevel(date) === null) return null;
    const points = CLOUD_FILE_COLS * CLOUD_FILE_ROWS;
    const altPoints = ALT_COLS * ALT_ROWS;
    const cover = (k: number, i: number) => {
      const code = bytes[points * (1 + k * FILE_STEPS + hour) + i];
      return code === 0 ? NaN : (code - 1) / 100;
    };
    const altitudes = points * (1 + 3 * FILE_STEPS);
    return (col, row) => {
      const i = row * CLOUD_FILE_COLS + col;
      const low = cover(0, i);
      if (Number.isNaN(low)) return null;
      const c0 = col >> 1;
      const r0 = row >> 1;
      const c1 = c0 + (col & 1);
      const r1 = r0 + (row & 1);
      const alt = (plane: number) => {
        const o = altitudes + (plane * FILE_STEPS + hour) * altPoints;
        const mean =
          bytes[o + r0 * ALT_COLS + c0] + bytes[o + r0 * ALT_COLS + c1] +
          bytes[o + r1 * ALT_COLS + c0] + bytes[o + r1 * ALT_COLS + c1];
        return mean / 4 - 1;
      };
      return {
        low,
        mid: cover(1, i),
        high: cover(2, i),
        levelCover: ALTITUDES_M.map((_, k) => Math.max(0, alt(k)) / 100),
        levelHeightM: ALTITUDES_M.map((m, k) => m + (alt(k + ALTITUDES_M.length) - 127) * 10),
        elevationM: Math.max(0, bytes[i] - 1) * 20,
      };
    };
  }

  /** Stores the files of an area for all days, for use without a connection. */
  async prefetchPack(bbox: Bbox, packId: string): Promise<boolean> {
    await this.refresh();
    const { index } = this;
    if (!index || !isDeviceOnline()) return false;
    const keys: string[] = [];
    for (const { date, finest } of index.days) {
      let level = finest;
      while (level > COARSEST_FILE_LEVEL && tilesIn(bbox, date, level).length > 24) level--;
      for (let l = COARSEST_FILE_LEVEL; l <= level; l++) keys.push(...tilesIn(bbox, date, l).map(keyOf));
      keys.push(cloudKey(date));
    }
    const files: Array<[string, Uint8Array]> = [];
    let next = 0;
    const work = async () => {
      while (next < keys.length) {
        const key = keys[next++];
        files.push([key, new Uint8Array(await this.fetchFile(`${key}?v=${Date.parse(index.createdAt)}`))]);
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, work));
    this.useStored({ index, files });
    await putKvRecord(`${KV_FILE_PACK_PREFIX}${packId}`, { index, files });
    return true;
  }

  private async restore(): Promise<void> {
    try {
      const packs = await listKvByPrefix<StoredForecastFiles>(KV_FILE_PACK_PREFIX);
      const last = await getKvRecord<StoredForecastFiles>(KV_KEY);
      for (const { value } of packs) this.useStored(value);
      if (last) this.useStored(last);
    } catch {
      // Without a store there are no offline copies
    }
  }

  /** Keeps the view as it is now for the next start without a connection. */
  saveSoon(ids: FileTileId[]): void {
    if (this.saveTimer !== null) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      const { index } = this;
      if (!index || !isDeviceOnline()) return;
      const files: Array<[string, Uint8Array]> = [];
      for (const key of ids.map(keyOf)) {
        const tile = this.tiles.get(key);
        if (tile) files.push([key, tile.packed]);
      }
      for (const [date, day] of this.cloudDays) files.push([cloudKey(date), day.packed]);
      void putKvRecord(KV_KEY, { index, files });
    }, SAVE_AFTER_MS);
  }

  /** The newest copy wins where two overlap. */
  private useStored(copy: StoredForecastFiles): void {
    if (!(copy.index?.v >= OLDEST_STORED_VERSION && copy.index.v <= FILE_VERSION)) return;
    const isNewer = !this.storedIndex || copy.index.createdAt >= this.storedIndex.createdAt;
    if (isNewer) this.storedIndex = copy.index;
    for (const [key, bytes] of copy.files) if (isNewer || !this.stored.has(key)) this.stored.set(key, bytes);
  }
}
