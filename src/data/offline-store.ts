import type { OfflineMapPack, OfflineStorageStats } from '../types';

export const OFFLINE_DB_NAME = 'mt-offline-db';
export const OFFLINE_DB_VERSION = 1;
export const MAX_PASSIVE_TILES = 1500;
/** Written by public/sw.js too, which must use the same name. */
export const SW_DATA_CACHE_NAME = 'mt-offline-v6';

export class OfflineStorageFullError extends Error {
  constructor() {
    super('Not enough free storage on this device for this map.');
    this.name = 'OfflineStorageFullError';
  }
}

export const KV_CLOUD_PACK_PREFIX = 'weather:cloudpack:';
export const KV_FILE_PACK_PREFIX = 'weather:filepack:';
const STORE_TILES = 'tiles';
const STORE_PACKS = 'packs';
const STORE_KV = 'kv';

export const ALLOWED_TILE_HOSTS = new Set([
  'a.tile.opentopomap.org',
  'b.tile.opentopomap.org',
  'c.tile.opentopomap.org',
  'tile.opentopomap.org',
  'server.arcgisonline.com',
  'wmts.geo.admin.ch',
  'tiles.mapterhorn.com',
  's3.amazonaws.com',
  'tiles.openfreemap.org',
]);

export interface StoredTileRecord {
  url: string;
  data: ArrayBuffer;
  contentType: string;
  sizeBytes: number;
  updatedAt: number;
  lastAccessAt: number;
  packIds: string[];
}

interface KvRecord<T = unknown> {
  key: string;
  value: T;
  updatedAt: number;
}

export interface TileFetchResult {
  data: ArrayBuffer;
  contentType: string;
  fromCache: boolean;
}

export interface MemoryOfflineAdapter {
  tiles: Map<string, StoredTileRecord>;
  packs: Map<string, OfflineMapPack>;
  kv: Map<string, KvRecord>;
}

let memoryAdapter: MemoryOfflineAdapter | null = null;
let dbPromise: Promise<IDBDatabase | null> | null = null;

export function createMemoryOfflineAdapter(): MemoryOfflineAdapter {
  return {
    tiles: new Map(),
    packs: new Map(),
    kv: new Map(),
  };
}

export function setTestMemoryStore(adapter: MemoryOfflineAdapter | null): void {
  memoryAdapter = adapter;
}

export function isAllowedTileUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (!ALLOWED_TILE_HOSTS.has(parsed.hostname)) return false;
  if (parsed.hostname === 's3.amazonaws.com') {
    return parsed.pathname.startsWith('/elevation-tiles-prod/');
  }
  return true;
}

export function canonicalizeTileUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (/^[abc]\.tile\.opentopomap\.org$/i.test(parsed.hostname)) {
      parsed.hostname = 'tile.opentopomap.org';
      return parsed.toString();
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

export function toCachedTileUrl(httpsUrl: string): string {
  if (httpsUrl.startsWith('https://')) {
    return `mtcache://${httpsUrl.slice('https://'.length)}`;
  }
  if (httpsUrl.startsWith('http://')) {
    return `mtcache://${httpsUrl.slice('http://'.length)}`;
  }
  return httpsUrl;
}

export function fromCachedTileUrl(mtcacheUrl: string): string {
  if (mtcacheUrl.startsWith('mtcache://')) {
    return `https://${mtcacheUrl.slice('mtcache://'.length)}`;
  }
  return mtcacheUrl;
}

function getIndexedDbFactory(): IDBFactory | null {
  try {
    const factory = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
    return factory ?? null;
  } catch {
    return null;
  }
}

export function isOfflineStoreSupported(): boolean {
  if (memoryAdapter) return true;
  return getIndexedDbFactory() !== null;
}

function openDb(): Promise<IDBDatabase | null> {
  if (memoryAdapter) return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  const factory = getIndexedDbFactory();
  if (!factory) return Promise.resolve(null);

  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = factory.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_TILES)) {
          db.createObjectStore(STORE_TILES, { keyPath: 'url' });
        }
        if (!db.objectStoreNames.contains(STORE_PACKS)) {
          db.createObjectStore(STORE_PACKS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_KV)) {
          db.createObjectStore(STORE_KV, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        // Safari closes the database of a page that was in the background
        db.onclose = () => {
          dbPromise = null;
        };
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = null;
        resolve(null);
      };
      req.onblocked = () => {
        dbPromise = null;
        resolve(null);
      };
    } catch {
      dbPromise = null;
      resolve(null);
    }
  });

  return dbPromise;
}

/** Safari drops the connection without a close event, and every later use of it fails. */
function isConnectionLost(err: unknown): boolean {
  const { name, message } = (err ?? {}) as Partial<DOMException>;
  return name === 'InvalidStateError' || (name === 'UnknownError' && /connection/i.test(message ?? ''));
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

function mergePackIds(existing: string[] | undefined, packId?: string): string[] {
  const set = new Set(existing ?? []);
  if (packId) set.add(packId);
  return Array.from(set);
}

let passiveWriteCounter = 0;

async function prunePassiveTilesMemory(adapter: MemoryOfflineAdapter): Promise<void> {
  const passive: StoredTileRecord[] = [];
  for (const rec of adapter.tiles.values()) {
    if (rec.packIds.length === 0) passive.push(rec);
  }
  if (passive.length <= MAX_PASSIVE_TILES) return;
  passive.sort((a, b) => a.lastAccessAt - b.lastAccessAt);
  const toDrop = passive.length - MAX_PASSIVE_TILES;
  for (let i = 0; i < toDrop; i++) {
    adapter.tiles.delete(passive[i].url);
  }
}

async function prunePassiveTilesIdb(db: IDBDatabase): Promise<void> {
  try {
    const tx = db.transaction(STORE_TILES, 'readwrite');
    const store = tx.objectStore(STORE_TILES);
    const passive: Array<{ url: string; lastAccessAt: number }> = [];

    await new Promise<void>((resolve) => {
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) {
          resolve();
          return;
        }
        const rec = cursor.value as StoredTileRecord;
        if (!rec.packIds || rec.packIds.length === 0) {
          passive.push({ url: rec.url, lastAccessAt: rec.lastAccessAt ?? rec.updatedAt ?? 0 });
        }
        cursor.continue();
      };
      cursorReq.onerror = () => resolve();
    });

    if (passive.length > MAX_PASSIVE_TILES) {
      passive.sort((a, b) => a.lastAccessAt - b.lastAccessAt);
      const dropCount = passive.length - MAX_PASSIVE_TILES;
      for (let i = 0; i < dropCount; i++) {
        store.delete(passive[i].url);
      }
    }
    await txDone(tx);
  } catch {
    // Best-effort pruning
  }
}

export async function getTileRecord(
  rawUrl: string,
  mayReopen = true
): Promise<StoredTileRecord | null> {
  const key = canonicalizeTileUrl(rawUrl);

  if (memoryAdapter) {
    const found = memoryAdapter.tiles.get(key);
    if (!found) return null;
    found.lastAccessAt = Date.now();
    return {
      ...found,
      data: found.data.slice(0),
      packIds: [...found.packIds],
    };
  }

  const db = await openDb();
  if (!db) return null;

  try {
    const tx = db.transaction(STORE_TILES, 'readonly');
    const rec = (await reqToPromise(tx.objectStore(STORE_TILES).get(key))) as
      | StoredTileRecord
      | undefined;
    if (!rec) return null;
    return {
      ...rec,
      data: rec.data.slice(0),
      packIds: Array.isArray(rec.packIds) ? [...rec.packIds] : [],
    };
  } catch (err) {
    if (!mayReopen || !isConnectionLost(err)) return null;
    dbPromise = null;
    return getTileRecord(rawUrl, false);
  }
}

export async function putTileRecord(
  rawUrl: string,
  data: ArrayBuffer,
  contentType: string,
  packId?: string
): Promise<void> {
  const key = canonicalizeTileUrl(rawUrl);
  const now = Date.now();
  // Always clone ArrayBuffer so transfers/decoding never detach stored bytes
  const clonedData = data.slice(0);

  if (memoryAdapter) {
    const existing = memoryAdapter.tiles.get(key);
    const nextRecord: StoredTileRecord = {
      url: key,
      data: clonedData,
      contentType,
      sizeBytes: clonedData.byteLength,
      updatedAt: now,
      lastAccessAt: now,
      packIds: mergePackIds(existing?.packIds, packId),
    };
    memoryAdapter.tiles.set(key, nextRecord);
    if (!packId) {
      await prunePassiveTilesMemory(memoryAdapter);
    }
    return;
  }

  const db = await openDb();
  if (!db) {
    if (packId) throw new Error('Offline storage is unavailable');
    return;
  }

  try {
    const tx = db.transaction(STORE_TILES, 'readwrite');
    const store = tx.objectStore(STORE_TILES);
    const existing = (await reqToPromise(store.get(key))) as StoredTileRecord | undefined;
    const nextRecord: StoredTileRecord = {
      url: key,
      data: clonedData,
      contentType,
      sizeBytes: clonedData.byteLength,
      updatedAt: now,
      lastAccessAt: now,
      packIds: mergePackIds(existing?.packIds, packId),
    };
    store.put(nextRecord);
    await txDone(tx);

    if (!packId) {
      passiveWriteCounter += 1;
      if (passiveWriteCounter % 40 === 0) {
        void prunePassiveTilesIdb(db);
      }
    }
  } catch (err) {
    if (isConnectionLost(err)) dbPromise = null;
    // What was only kept in passing may be lost, a map the user asked for may not
    if (!packId) return;
    if ((err as DOMException | null)?.name === 'QuotaExceededError') throw new OfflineStorageFullError();
    throw err;
  }
}

export async function listOfflinePacks(): Promise<OfflineMapPack[]> {
  if (memoryAdapter) {
    return Array.from(memoryAdapter.packs.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  const db = await openDb();
  if (!db) return [];

  try {
    const tx = db.transaction(STORE_PACKS, 'readonly');
    const packs = (await reqToPromise(tx.objectStore(STORE_PACKS).getAll())) as OfflineMapPack[];
    return packs.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

export async function saveOfflinePack(pack: OfflineMapPack): Promise<void> {
  if (memoryAdapter) {
    memoryAdapter.packs.set(pack.id, { ...pack, bbox: [...pack.bbox], zooms: [...pack.zooms] });
    return;
  }

  const db = await openDb();
  if (!db) return;

  try {
    const tx = db.transaction(STORE_PACKS, 'readwrite');
    tx.objectStore(STORE_PACKS).put(pack);
    await txDone(tx);
  } catch {
    // Ignore quota errors
  }
}

export async function deleteOfflinePack(packId: string): Promise<void> {
  if (memoryAdapter) {
    for (const [key, rec] of Array.from(memoryAdapter.tiles.entries())) {
      if (rec.packIds.includes(packId)) {
        const nextIds = rec.packIds.filter((id) => id !== packId);
        if (nextIds.length === 0) {
          memoryAdapter.tiles.delete(key);
        } else {
          rec.packIds = nextIds;
        }
      }
    }
    memoryAdapter.packs.delete(packId);
    memoryAdapter.kv.delete(`weather:pack:${packId}`);
    memoryAdapter.kv.delete(`weather:surfacepack:${packId}`);
    memoryAdapter.kv.delete(`${KV_FILE_PACK_PREFIX}${packId}`);
    memoryAdapter.kv.delete(`${KV_CLOUD_PACK_PREFIX}${packId}`);
    return;
  }

  const db = await openDb();
  if (!db) return;

  try {
    const tx = db.transaction([STORE_TILES, STORE_PACKS, STORE_KV], 'readwrite');
    const tileStore = tx.objectStore(STORE_TILES);
    await new Promise<void>((resolve) => {
      const req = tileStore.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve();
          return;
        }
        const rec = cursor.value as StoredTileRecord;
        if (Array.isArray(rec.packIds) && rec.packIds.includes(packId)) {
          const nextIds = rec.packIds.filter((id) => id !== packId);
          if (nextIds.length === 0) {
            cursor.delete();
          } else {
            cursor.update({ ...rec, packIds: nextIds });
          }
        }
        cursor.continue();
      };
      req.onerror = () => resolve();
    });
    tx.objectStore(STORE_PACKS).delete(packId);
    tx.objectStore(STORE_KV).delete(`weather:pack:${packId}`);
    tx.objectStore(STORE_KV).delete(`weather:surfacepack:${packId}`);
    tx.objectStore(STORE_KV).delete(`${KV_FILE_PACK_PREFIX}${packId}`);
    tx.objectStore(STORE_KV).delete(`${KV_CLOUD_PACK_PREFIX}${packId}`);
    await txDone(tx);
  } catch {
    // Ignore storage errors
  }
}

export async function clearPassiveTileCache(): Promise<void> {
  if (memoryAdapter) {
    for (const [key, rec] of Array.from(memoryAdapter.tiles.entries())) {
      if (rec.packIds.length === 0) {
        memoryAdapter.tiles.delete(key);
      }
    }
    return;
  }

  const db = await openDb();
  if (!db) return;

  try {
    const tx = db.transaction(STORE_TILES, 'readwrite');
    const tileStore = tx.objectStore(STORE_TILES);
    await new Promise<void>((resolve) => {
      const req = tileStore.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve();
          return;
        }
        const rec = cursor.value as StoredTileRecord;
        if (!rec.packIds || rec.packIds.length === 0) {
          cursor.delete();
        }
        cursor.continue();
      };
      req.onerror = () => resolve();
    });
    await txDone(tx);
  } catch {
    // Ignore storage errors
  }
}

export async function clearAllOfflineStorage(): Promise<void> {
  if (memoryAdapter) {
    memoryAdapter.tiles.clear();
    memoryAdapter.packs.clear();
    memoryAdapter.kv.clear();
    return;
  }

  const db = await openDb();
  if (db) {
    try {
      const tx = db.transaction([STORE_TILES, STORE_PACKS, STORE_KV], 'readwrite');
      tx.objectStore(STORE_TILES).clear();
      tx.objectStore(STORE_PACKS).clear();
      tx.objectStore(STORE_KV).clear();
      await txDone(tx);
    } catch {
      // Ignore storage errors
    }
  }

  // Pistes, routes and forecasts kept by the service worker. The app itself stays available offline
  try {
    if (typeof caches !== 'undefined') {
      await caches.delete(SW_DATA_CACHE_NAME);
    }
  } catch {
    // Ignore CacheStorage errors
  }
}

export async function getOfflineStorageStats(): Promise<OfflineStorageStats> {
  if (memoryAdapter) {
    let totalTiles = 0;
    let downloadedTiles = 0;
    let passiveTiles = 0;
    let totalBytes = 0;
    let downloadedBytes = 0;
    for (const rec of memoryAdapter.tiles.values()) {
      totalTiles += 1;
      totalBytes += rec.sizeBytes;
      if (rec.packIds.length > 0) {
        downloadedTiles += 1;
        downloadedBytes += rec.sizeBytes;
      } else {
        passiveTiles += 1;
      }
    }
    const packs = Array.from(memoryAdapter.packs.values()).sort(
      (a, b) => b.updatedAt - a.updatedAt
    );
    return {
      supported: true,
      totalTiles,
      downloadedTiles,
      passiveTiles,
      totalBytes,
      downloadedBytes,
      packCount: packs.length,
      packs,
    };
  }

  const db = await openDb();
  if (!db) {
    return {
      supported: false,
      totalTiles: 0,
      downloadedTiles: 0,
      passiveTiles: 0,
      totalBytes: 0,
      downloadedBytes: 0,
      packCount: 0,
      packs: [],
    };
  }

  try {
    const tx = db.transaction([STORE_TILES, STORE_PACKS], 'readonly');
    const tileStore = tx.objectStore(STORE_TILES);
    let totalTiles = 0;
    let downloadedTiles = 0;
    let passiveTiles = 0;
    let totalBytes = 0;
    let downloadedBytes = 0;

    await new Promise<void>((resolve) => {
      const req = tileStore.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve();
          return;
        }
        const rec = cursor.value as StoredTileRecord;
        const size = rec.sizeBytes ?? rec.data?.byteLength ?? 0;
        totalTiles += 1;
        totalBytes += size;
        if (Array.isArray(rec.packIds) && rec.packIds.length > 0) {
          downloadedTiles += 1;
          downloadedBytes += size;
        } else {
          passiveTiles += 1;
        }
        cursor.continue();
      };
      req.onerror = () => resolve();
    });

    const packs = (await reqToPromise(tx.objectStore(STORE_PACKS).getAll())) as OfflineMapPack[];
    packs.sort((a, b) => b.updatedAt - a.updatedAt);

    return {
      supported: true,
      totalTiles,
      downloadedTiles,
      passiveTiles,
      totalBytes,
      downloadedBytes,
      packCount: packs.length,
      packs,
    };
  } catch {
    return {
      supported: false,
      totalTiles: 0,
      downloadedTiles: 0,
      passiveTiles: 0,
      totalBytes: 0,
      downloadedBytes: 0,
      packCount: 0,
      packs: [],
    };
  }
}

export async function getKvRecord<T>(key: string): Promise<T | null> {
  if (memoryAdapter) {
    const rec = memoryAdapter.kv.get(key);
    return rec ? (rec.value as T) : null;
  }

  const db = await openDb();
  if (!db) return null;

  try {
    const tx = db.transaction(STORE_KV, 'readonly');
    const rec = (await reqToPromise(tx.objectStore(STORE_KV).get(key))) as KvRecord<T> | undefined;
    return rec ? rec.value : null;
  } catch {
    return null;
  }
}

export async function putKvRecord<T>(key: string, value: T): Promise<void> {
  const rec: KvRecord<T> = { key, value, updatedAt: Date.now() };
  if (memoryAdapter) {
    memoryAdapter.kv.set(key, rec);
    return;
  }

  const db = await openDb();
  if (!db) return;

  try {
    const tx = db.transaction(STORE_KV, 'readwrite');
    tx.objectStore(STORE_KV).put(rec);
    await txDone(tx);
  } catch {
    // Ignore quota errors
  }
}

export async function deleteKvRecord(key: string): Promise<void> {
  if (memoryAdapter) {
    memoryAdapter.kv.delete(key);
    return;
  }

  const db = await openDb();
  if (!db) return;

  try {
    const tx = db.transaction(STORE_KV, 'readwrite');
    tx.objectStore(STORE_KV).delete(key);
    await txDone(tx);
  } catch {
    // Ignore storage errors
  }
}

export async function listKvByPrefix<T>(
  prefix: string
): Promise<Array<{ key: string; value: T; updatedAt: number }>> {
  if (memoryAdapter) {
    const out: Array<{ key: string; value: T; updatedAt: number }> = [];
    for (const [k, rec] of memoryAdapter.kv.entries()) {
      if (k.startsWith(prefix)) {
        out.push({ key: k, value: rec.value as T, updatedAt: rec.updatedAt });
      }
    }
    return out;
  }

  const db = await openDb();
  if (!db) return [];

  try {
    const tx = db.transaction(STORE_KV, 'readonly');
    const store = tx.objectStore(STORE_KV);
    const out: Array<{ key: string; value: T; updatedAt: number }> = [];

    await new Promise<void>((resolve) => {
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve();
          return;
        }
        const rec = cursor.value as KvRecord<T>;
        if (rec.key.startsWith(prefix)) {
          out.push({ key: rec.key, value: rec.value, updatedAt: rec.updatedAt });
        }
        cursor.continue();
      };
      req.onerror = () => resolve();
    });

    return out;
  } catch {
    return [];
  }
}

function createAbortError(message = 'Tile request aborted'): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

async function fetchSingleUrlLive(
  url: string,
  timeoutMs: number,
  callerSignal?: AbortSignal
): Promise<{ data: ArrayBuffer; contentType: string }> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onCallerAbort = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) {
      clearTimeout(timer);
      throw createAbortError();
    }
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  try {
    // Use default cache mode and NO custom headers to avoid CORS preflight failures on public tile servers
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`Tile HTTP ${res.status} for ${url}`);
    }
    const data = await res.arrayBuffer();
    const contentType = res.headers.get('content-type') || 'application/octet-stream';
    return { data, contentType };
  } catch (err) {
    if (callerSignal?.aborted) {
      throw createAbortError();
    }
    if (timedOut) {
      throw new Error(`Tile request timed out after ${timeoutMs}ms for ${url}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

/**
 * Strict network-first tile fetcher with IndexedDB fallback.
 * - When `online` is true, always attempts live network FIRST (never short-circuits from cache).
 * - On live success, asynchronously writes a cloned copy to IndexedDB (preserving any pack pins).
 * - Only falls back to IndexedDB if offline or live network failed/timed out (not caller abort).
 */
export async function fetchTileNetworkFirst(
  url: string,
  opts: {
    online: boolean;
    signal?: AbortSignal;
    timeoutMs?: number;
    fallbackUrl?: string;
    packId?: string;
  }
): Promise<TileFetchResult> {
  if (opts.signal?.aborted) {
    throw createAbortError();
  }
  if (!isAllowedTileUrl(url)) {
    throw new Error(`Disallowed tile URL: ${url}`);
  }
  if (opts.fallbackUrl && !isAllowedTileUrl(opts.fallbackUrl)) {
    throw new Error(`Disallowed fallback tile URL: ${opts.fallbackUrl}`);
  }

  const timeoutMs = opts.timeoutMs ?? 6500;
  let lastErr: unknown = null;

  if (opts.online) {
    try {
      const live = await fetchSingleUrlLive(url, timeoutMs, opts.signal);
      const saved = putTileRecord(url, live.data, live.contentType, opts.packId);
      if (opts.packId) await saved;
      return { data: live.data, contentType: live.contentType, fromCache: false };
    } catch (err) {
      if (opts.signal?.aborted || isAbortError(err)) {
        throw createAbortError();
      }
      if (err instanceof OfflineStorageFullError) throw err;
      lastErr = err;
    }

    if (opts.fallbackUrl) {
      try {
        const liveFallback = await fetchSingleUrlLive(opts.fallbackUrl, timeoutMs, opts.signal);
        const saved = putTileRecord(
          opts.fallbackUrl,
          liveFallback.data,
          liveFallback.contentType,
          opts.packId
        );
        if (opts.packId) await saved;
        return {
          data: liveFallback.data,
          contentType: liveFallback.contentType,
          fromCache: false,
        };
      } catch (err) {
        if (opts.signal?.aborted || isAbortError(err)) {
          throw createAbortError();
        }
        if (err instanceof OfflineStorageFullError) throw err;
        lastErr = err;
      }
    }
  }

  // Fallback to IndexedDB (explicitly downloaded packs + passive fallback cache)
  const cachedPrimary = await getTileRecord(url);
  if (cachedPrimary) {
    return {
      data: cachedPrimary.data,
      contentType: cachedPrimary.contentType,
      fromCache: true,
    };
  }

  if (opts.fallbackUrl) {
    const cachedFallback = await getTileRecord(opts.fallbackUrl);
    if (cachedFallback) {
      return {
        data: cachedFallback.data,
        contentType: cachedFallback.contentType,
        fromCache: true,
      };
    }
  }

  throw lastErr ?? new Error(`Offline and tile not cached: ${url}`);
}
