import { addProtocol } from 'maplibre-gl';
import {
  BASEMAP_SOURCES,
  DEM_FALLBACK_TILES,
  DEM_PRIMARY_TILES,
  OPENFREEMAP_TILES,
  SWISS_BOUNDS,
  WAYMARKED_HIKING_TILES,
} from '../config/alps';
import { isDeviceOnline, isNativeApp } from '../platform/ios';
import type {
  BasemapId,
  OfflineDownloadProgress,
  OfflineMapPack,
  OfflineStorageStats,
  SeasonMode,
} from '../types';
import {
  LEGACY_SW_CACHE_NAME,
  canonicalizeTileUrl,
  clearAllOfflineStorage,
  clearPassiveTileCache,
  deleteOfflinePack,
  fetchTileNetworkFirst,
  fromCachedTileUrl,
  getOfflineStorageStats,
  listOfflinePacks,
  putTileRecord,
  saveOfflinePack,
} from './offline-store';
import { SKI_TILES_MAX_ZOOM, SKI_TILES_MIN_ZOOM, prefetchSkiTiles } from './ski-tiles';

export const OFFLINE_CACHE_NAME = LEGACY_SW_CACHE_NAME;
export const MAX_OFFLINE_TILES = 120;
export const DEFAULT_PACK_MAX_TILES = 450;

/** 2: Topo is drawn from vector tiles. Older packs hold map images that are no longer used. */
export const OFFLINE_PACK_FORMAT = 2;

export function offlinePackNeedsUpdate(pack: OfflineMapPack): boolean {
  return (pack.format ?? 1) < OFFLINE_PACK_FORMAT;
}

export interface TileCoord {
  z: number;
  x: number;
  y: number;
}

export interface OfflineCacheResult {
  cached: number;
  failed: number;
  total: number;
}

export interface OfflineCacheStats {
  tileCount: number;
  supported: boolean;
}

export interface PlannedTileDownload {
  url: string;
  fallbackUrl?: string;
  kind: 'basemap' | 'swiss' | 'overlay' | 'dem';
  z: number;
  x: number;
  y: number;
}

export interface OfflineDownloadPlan {
  bbox: [number, number, number, number];
  zooms: number[];
  tiles: PlannedTileDownload[];
}

export interface OfflinePackDownloadResult extends OfflineCacheResult {
  pack: OfflineMapPack;
  bytesDownloaded: number;
}

let cachedProtocolRegistered = false;

/**
 * Registers the `mtcache://` MapLibre protocol performing strict network-first fetches
 * with IndexedDB fallback (shared across Web, PWA, and native iOS WKWebView).
 */
export function registerCachedTileProtocol(): void {
  if (cachedProtocolRegistered) return;
  cachedProtocolRegistered = true;

  addProtocol('mtcache', async (params, abortController) => {
    const realUrl = fromCachedTileUrl(params.url);
    const mapterhornMatch = realUrl.match(
      /^https:\/\/tiles\.mapterhorn\.com\/(\d+)\/(\d+)\/(\d+)\.webp$/
    );
    const fallbackUrl = mapterhornMatch
      ? formatTileUrl(DEM_FALLBACK_TILES[0], {
          z: Number(mapterhornMatch[1]),
          x: Number(mapterhornMatch[2]),
          y: Number(mapterhornMatch[3]),
        })
      : undefined;

    const result = await fetchTileNetworkFirst(realUrl, {
      online: isDeviceOnline(),
      signal: abortController.signal,
      timeoutMs: 6500,
      fallbackUrl,
    });
    return { data: result.data };
  });
}

/**
 * Registers the offline Service Worker on Web/PWA only.
 * Native iOS WKWebView (`capacitor://localhost`) does not support Service Workers and
 * uses IndexedDB + `mtcache://` directly instead.
 */
export async function registerOfflineSw(baseUrl: string): Promise<boolean> {
  if (isNativeApp()) return false;
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return false;
  }
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  try {
    await navigator.serviceWorker.register(`${normalizedBase}sw.js`, {
      scope: normalizedBase,
    });
    return true;
  } catch {
    return false;
  }
}

function lonToTileX(lon: number, zoom: number): number {
  const n = 2 ** zoom;
  const raw = Math.floor(((lon + 180) / 360) * n);
  return Math.min(n - 1, Math.max(0, raw));
}

function latToTileY(lat: number, zoom: number): number {
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const rad = (clampedLat * Math.PI) / 180;
  const n = 2 ** zoom;
  const raw = Math.floor(
    ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n
  );
  return Math.min(n - 1, Math.max(0, raw));
}

function normalizeBbox(bbox: [number, number, number, number]): [number, number, number, number] {
  const [west, south, east, north] = bbox;
  return [
    Math.min(west, east),
    Math.min(south, north),
    Math.max(west, east),
    Math.max(south, north),
  ];
}

function bboxesIntersect(
  a: [number, number, number, number],
  b: [number, number, number, number]
): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

function formatTileUrl(template: string, tile: TileCoord): string {
  return template
    .replace('{z}', String(tile.z))
    .replace('{x}', String(tile.x))
    .replace('{y}', String(tile.y));
}

/**
 * Computes Web Mercator XYZ tile coordinates covering `bbox` ([west, south, east, north])
 * across the specified zoom levels, capped at 120 tiles so quick calls remain fast & polite.
 */
export function computeTileListForBbox(
  bbox: [number, number, number, number],
  zooms: number[],
  maxTiles = MAX_OFFLINE_TILES
): TileCoord[] {
  const [minLon, minLat, maxLon, maxLat] = normalizeBbox(bbox);

  const tiles: TileCoord[] = [];
  for (const z of zooms) {
    if (!Number.isInteger(z) || z < 0 || z > 20) continue;
    const xMin = lonToTileX(minLon, z);
    const xMax = lonToTileX(maxLon, z);
    // In XYZ tiling, higher latitude (north) has smaller y index
    const yMin = latToTileY(maxLat, z);
    const yMax = latToTileY(minLat, z);

    for (let x = xMin; x <= xMax; x++) {
      for (let y = yMin; y <= yMax; y++) {
        tiles.push({ z, x, y });
        if (tiles.length >= maxTiles) {
          return tiles;
        }
      }
    }
  }
  return tiles;
}

function getTileRangeWithOptionalHalo(
  bbox: [number, number, number, number],
  z: number,
  halo: number
): TileCoord[] {
  const [minLon, minLat, maxLon, maxLat] = normalizeBbox(bbox);
  const maxIdx = 2 ** z - 1;
  const xMin = Math.max(0, lonToTileX(minLon, z) - halo);
  const xMax = Math.min(maxIdx, lonToTileX(maxLon, z) + halo);
  const yMin = Math.max(0, latToTileY(maxLat, z) - halo);
  const yMax = Math.min(maxIdx, latToTileY(minLat, z) + halo);

  const out: TileCoord[] = [];
  for (let x = xMin; x <= xMax; x++) {
    for (let y = yMin; y <= yMax; y++) {
      out.push({ z, x, y });
    }
  }
  return out;
}

/**
 * Computes a complete on-device offline download plan around a planned tour or viewport area:
 * - Selected basemap (or both Topo + Satellite when requested)
 * - Swisstopo SWISSIMAGE automatically with Satellite when bbox intersects Switzerland
 * - Hiking trails in summer (pistes and lifts are bundled with the app)
 * - Terrarium DEM tiles (with Mapterhorn -> AWS fallback) including a +1 cardinal halo so
 *   on-device Slope Angle & SLABS-1LR Web Worker rendering works seamlessly offline.
 */
export function computeTourOfflinePlan(opts: {
  bbox: [number, number, number, number];
  basemap: BasemapId;
  season: SeasonMode;
  includeBothBasemaps?: boolean;
  padDeg?: number;
  maxTiles?: number;
}): OfflineDownloadPlan {
  const raw = normalizeBbox(opts.bbox);
  const pad = opts.padDeg ?? 0.01;
  const bbox: [number, number, number, number] = [
    raw[0] - pad,
    raw[1] - pad,
    raw[2] + pad,
    raw[3] + pad,
  ];
  const maxTiles = Math.max(10, opts.maxTiles ?? DEFAULT_PACK_MAX_TILES);
  const coversSwitzerland = bboxesIntersect(bbox, SWISS_BOUNDS);

  const basemapList: BasemapId[] = opts.includeBothBasemaps
    ? [opts.basemap, opts.basemap === 'topo' ? 'satellite' : 'topo']
    : [opts.basemap];

  const seenCanonical = new Set<string>();
  const tiles: PlannedTileDownload[] = [];
  const usedZooms = new Set<number>();

  const pushTile = (tile: PlannedTileDownload): boolean => {
    if (tiles.length >= maxTiles) return false;
    const key = canonicalizeTileUrl(tile.url);
    if (seenCanonical.has(key)) return true;
    seenCanonical.add(key);
    tiles.push(tile);
    usedZooms.add(tile.z);
    return true;
  };

  const addForBasemap = (bm: BasemapId, z: number): boolean => {
    const coreCoords = getTileRangeWithOptionalHalo(bbox, z, 0);
    for (const c of coreCoords) {
      // Topo is drawn from these tiles, and town and hut names come from them on both base maps
      if (!pushTile({ url: formatTileUrl(OPENFREEMAP_TILES, c), kind: 'basemap', ...c })) return false;
      if (bm !== 'satellite') continue;
      if (!pushTile({ url: formatTileUrl(BASEMAP_SOURCES.esriSatellite[0], c), kind: 'basemap', ...c })) {
        return false;
      }
      if (
        coversSwitzerland &&
        !pushTile({ url: formatTileUrl(BASEMAP_SOURCES.swisstopoAerial[0], c), kind: 'swiss', ...c })
      ) {
        return false;
      }
    }
    return true;
  };

  const addDemWithHalo = (z: number): boolean => {
    const coreCoords = getTileRangeWithOptionalHalo(bbox, z, 0);
    const coreSet = new Set(coreCoords.map((c) => `${c.x}/${c.y}`));
    const maxIdx = 2 ** z - 1;
    const demCoords: TileCoord[] = [...coreCoords];

    // +1 cardinal halo matching terrain-worker.ts neighbor fetches
    const haloSeen = new Set(coreSet);
    const cardinals: Array<[number, number]> = [
      [0, -1],
      [-1, 0],
      [1, 0],
      [0, 1],
    ];
    for (const c of coreCoords) {
      for (const [dx, dy] of cardinals) {
        const nx = c.x + dx;
        const ny = c.y + dy;
        if (nx < 0 || ny < 0 || nx > maxIdx || ny > maxIdx) continue;
        const k = `${nx}/${ny}`;
        if (!haloSeen.has(k)) {
          haloSeen.add(k);
          demCoords.push({ z, x: nx, y: ny });
        }
      }
    }

    for (const c of demCoords) {
      const primary = formatTileUrl(DEM_PRIMARY_TILES[0], c);
      const fallback = formatTileUrl(DEM_FALLBACK_TILES[0], c);
      if (!pushTile({ url: primary, fallbackUrl: fallback, kind: 'dem', ...c })) {
        return false;
      }
    }
    return true;
  };

  const addSeasonalOverlay = (z: number): boolean => {
    // Pistes and lifts are bundled with the app
    if (opts.season !== 'summer') return true;
    for (const c of getTileRangeWithOptionalHalo(bbox, z, 0)) {
      if (!pushTile({ url: formatTileUrl(WAYMARKED_HIKING_TILES[0], c), kind: 'overlay', ...c })) {
        return false;
      }
    }
    return true;
  };

  // Priority 1: Core zooms 11..13 (primary basemap, seasonal overlay, DEM + halo)
  const primaryBasemap = basemapList[0];
  let budgetOk = true;
  for (const z of [11, 12, 13]) {
    if (!addForBasemap(primaryBasemap, z)) {
      budgetOk = false;
      break;
    }
    if (!addDemWithHalo(z)) {
      budgetOk = false;
      break;
    }
    if (!addSeasonalOverlay(z)) {
      budgetOk = false;
      break;
    }
  }

  // Priority 2: Alternate basemap if user enabled both Topo & Satellite
  if (budgetOk && basemapList.length > 1) {
    for (const z of [11, 12, 13]) {
      if (!addForBasemap(basemapList[1], z)) {
        budgetOk = false;
        break;
      }
    }
  }

  // Priority 3: Zoom 14 detail on compact tours when tile budget permits
  if (budgetOk && tiles.length < maxTiles - 20) {
    const z14Count = getTileRangeWithOptionalHalo(bbox, 14, 0).length;
    if (z14Count <= 36) {
      if (addForBasemap(primaryBasemap, 14)) {
        addDemWithHalo(14);
      }
    }
  }

  return {
    bbox,
    zooms: Array.from(usedZooms).sort((a, b) => a - b),
    tiles,
  };
}

/**
 * Explicitly downloads and pins a map section (tiles + optional weather & avalanche snapshots)
 * into IndexedDB so the iOS & web apps can run 100% offline on-device.
 */
export async function downloadOfflinePack(opts: {
  id: string;
  name: string;
  kind: 'tour' | 'area';
  tourId?: string;
  bbox: [number, number, number, number];
  basemap: BasemapId;
  season: SeasonMode;
  includeBothBasemaps?: boolean;
  maxTiles?: number;
  onProgress?: (progress: OfflineDownloadProgress) => void;
  prefetchWeather?: () => Promise<boolean>;
  prefetchAvalanche?: () => Promise<boolean>;
}): Promise<OfflinePackDownloadResult> {
  const plan = computeTourOfflinePlan({
    bbox: opts.bbox,
    basemap: opts.basemap,
    season: opts.season,
    includeBothBasemaps: opts.includeBothBasemaps,
    maxTiles: opts.maxTiles ?? DEFAULT_PACK_MAX_TILES,
  });

  const total = plan.tiles.length;
  let done = 0;
  let cached = 0;
  let failed = 0;
  let bytesDownloaded = 0;
  const online = isDeviceOnline();

  opts.onProgress?.({
    packId: opts.id,
    phase: 'tiles',
    done: 0,
    total,
    cached: 0,
    failed: 0,
    bytesDownloaded: 0,
    message: online
      ? `Downloading 0/${total} map & DEM tiles…`
      : 'Offline — checking existing cached tiles…',
  });

  if (online && !isNativeApp()) {
    const zooms = [SKI_TILES_MIN_ZOOM, 9, 10, SKI_TILES_MAX_ZOOM];
    await prefetchSkiTiles(computeTileListForBbox(plan.bbox, zooms, 2000));
  }

  const concurrency = 6;
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (cursor < plan.tiles.length) {
      const tile = plan.tiles[cursor++];
      try {
        const res = await fetchTileNetworkFirst(tile.url, {
          online,
          fallbackUrl: tile.fallbackUrl,
          timeoutMs: 8000,
          packId: opts.id,
        });
        if (res.fromCache) {
          // Ensure already-cached tile gets pinned to this explicit pack
          await putTileRecord(tile.url, res.data, res.contentType, opts.id);
        }
        cached += 1;
        bytesDownloaded += res.data.byteLength;
      } catch {
        failed += 1;
      } finally {
        done += 1;
        opts.onProgress?.({
          packId: opts.id,
          phase: 'tiles',
          done,
          total,
          cached,
          failed,
          bytesDownloaded,
          message: `Downloaded ${cached}/${total} tiles (${(bytesDownloaded / (1024 * 1024)).toFixed(1)} MB)…`,
        });
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, plan.tiles.length) }, () => worker())
  );

  let hasWeather = false;
  if (opts.prefetchWeather) {
    opts.onProgress?.({
      packId: opts.id,
      phase: 'weather',
      done,
      total,
      cached,
      failed,
      bytesDownloaded,
      message: 'Caching high-resolution weather forecast…',
    });
    try {
      hasWeather = await opts.prefetchWeather();
    } catch {
      hasWeather = false;
    }
  }

  let hasAvalanche = false;
  if (opts.prefetchAvalanche) {
    opts.onProgress?.({
      packId: opts.id,
      phase: 'avalanche',
      done,
      total,
      cached,
      failed,
      bytesDownloaded,
      message: 'Caching official avalanche bulletins…',
    });
    try {
      hasAvalanche = await opts.prefetchAvalanche();
    } catch {
      hasAvalanche = false;
    }
  }

  const existing = (await listOfflinePacks()).find((p) => p.id === opts.id);
  const now = Date.now();
  const pack: OfflineMapPack = {
    id: opts.id,
    name: opts.name,
    kind: opts.kind,
    tourId: opts.tourId,
    bbox: plan.bbox,
    basemap: opts.basemap,
    includeBothBasemaps: opts.includeBothBasemaps,
    season: opts.season,
    zooms: plan.zooms,
    format: OFFLINE_PACK_FORMAT,
    tileCount: cached,
    bytesTotal: bytesDownloaded,
    hasWeather,
    hasAvalanche,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  await saveOfflinePack(pack);

  opts.onProgress?.({
    packId: opts.id,
    phase: 'done',
    done: total,
    total,
    cached,
    failed,
    bytesDownloaded,
    message: `Saved ${cached}/${total} tiles (${(bytesDownloaded / (1024 * 1024)).toFixed(1)} MB)${hasWeather ? ' + weather' : ''}${hasAvalanche ? ' + bulletins' : ''}.`,
  });

  return { pack, cached, failed, total, bytesDownloaded };
}

/**
 * Backwards-compatible wrapper that downloads an area pack into IndexedDB.
 */
export async function cacheAreaForOffline(
  bbox: [number, number, number, number],
  basemap: BasemapId,
  onProgress?: (done: number, total: number) => void
): Promise<OfflineCacheResult> {
  const res = await downloadOfflinePack({
    id: `area-${Date.now()}`,
    name: 'Saved Map Area',
    kind: 'area',
    bbox,
    basemap,
    season: 'winter',
    maxTiles: MAX_OFFLINE_TILES,
    onProgress: onProgress ? (p) => onProgress(p.done, p.total) : undefined,
  });
  return { cached: res.cached, failed: res.failed, total: res.total };
}

export async function getOfflineCacheStats(): Promise<OfflineCacheStats> {
  const stats = await getOfflineStorageStats();
  return { tileCount: stats.totalTiles, supported: stats.supported };
}

export async function clearOfflineCache(): Promise<void> {
  await clearAllOfflineStorage();
}

export {
  clearAllOfflineStorage,
  clearPassiveTileCache,
  deleteOfflinePack,
  getOfflineStorageStats,
  listOfflinePacks,
};
export type { OfflineStorageStats };
