import { addProtocol } from 'maplibre-gl';
import {
  BASEMAP_SOURCES,
  DEM_FALLBACK_TILES,
  DEM_PRIMARY_TILES,
  OPENFREEMAP_TILES,
  SWISS_BOUNDS,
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
  OfflineStorageFullError,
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
import { driveFileUrl } from '../tour/drive-time';
import { hutViewsUrl } from '../tour/similar-huts';
import { trailTileUrls } from '../tour/trail-network';
import { stationStore } from './stations';
import { SNOW_MAP_MAX_ZOOM, SNOW_MAP_MIN_ZOOM, snowMap } from './snow-map';
import { BUNDLED_MAX_ZOOM, BUNDLED_MIN_ZOOM, bundledTileUrls, saveBundledTile } from './bundled-tiles';

export const MAX_OFFLINE_TILES = 120;
export const DEFAULT_PACK_MAX_TILES = 2000;

/** The map can be zoomed out to 6.2. */
const MIN_PACK_ZOOM = 6;
/** Terrain tiles about 50 km wide. The ones around an area hold all mountains that can shade it. */
const FAR_TERRAIN_ZOOM = 9;
/** The finest level that exists of the map data and of the terrain. */
const MAX_MAP_ZOOM = 14;
const MAX_TERRAIN_ZOOM = 14;
const MAX_SATELLITE_ZOOM = 16;
const DETAILED_SATELLITE_ZOOM = 14;

/**
 * 2: Topo is drawn from vector tiles. 3: Hiking routes are too.
 * 4: Every zoom level is saved, from the whole Alps to single buildings.
 */
export const OFFLINE_PACK_FORMAT = 4;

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
  /** False if the area is too large to be saved with single paths and buildings. */
  isDetailed: boolean;
}

export interface OfflinePackDownloadResult extends OfflineCacheResult {
  pack: OfflineMapPack;
  bytesDownloaded: number;
  isDetailed: boolean;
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
 * - Map data for Topo and all names, plus Satellite when selected or requested
 * - Swisstopo SWISSIMAGE automatically with Satellite when bbox intersects Switzerland
 * - Pistes, lifts and hiking routes are bundled with the app and need no download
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

  const withSatellite = opts.basemap === 'satellite' || opts.includeBothBasemaps === true;

  const tiles: PlannedTileDownload[] = [];
  const usedZooms = new Set<number>();
  const deepest = { map: 0, satellite: 0 };

  type Level = Omit<PlannedTileDownload, 'z' | 'x' | 'y'> & TileCoord;

  // Topo is drawn from these tiles, and town and hut names come from them on both base maps
  const mapLevel = (z: number): Level[] =>
    getTileRangeWithOptionalHalo(bbox, z, 0).map((c) => ({
      url: formatTileUrl(OPENFREEMAP_TILES, c),
      kind: 'basemap',
      ...c,
    }));

  const satelliteLevel = (z: number): Level[] =>
    getTileRangeWithOptionalHalo(bbox, z, 0).flatMap((c) => {
      const esri: Level = { url: formatTileUrl(BASEMAP_SOURCES.esriSatellite[0], c), kind: 'basemap', ...c };
      if (!coversSwitzerland) return [esri];
      return [esri, { url: formatTileUrl(BASEMAP_SOURCES.swisstopoAerial[0], c), kind: 'swiss', ...c }];
    });

  /** With the neighbours above, below and beside the area, which slopes at its edge need. */
  const terrainLevel = (z: number): Level[] => {
    const core = getTileRangeWithOptionalHalo(bbox, z, 0);
    const xs = core.map((c) => c.x);
    const ys = core.map((c) => c.y);
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    return getTileRangeWithOptionalHalo(bbox, z, 1)
      // Mountains far away also cast shadows, so there the corners count too
      .filter((c) => z === FAR_TERRAIN_ZOOM || (c.x >= x0 && c.x <= x1) || (c.y >= y0 && c.y <= y1))
      .map((c) => ({
        url: formatTileUrl(DEM_PRIMARY_TILES[0], c),
        fallbackUrl: formatTileUrl(DEM_FALLBACK_TILES[0], c),
        kind: 'dem',
        ...c,
      }));
  };

  /** Adds a zoom level only as a whole: a level with holes would show gaps in the middle of the area. */
  const addLevel = (level: Level[], z: number): boolean => {
    if (tiles.length + level.length > maxTiles) return false;
    tiles.push(...level);
    usedZooms.add(z);
    return true;
  };

  // Every level is needed: the map asks for the one that fits the view, and only falls back to coarser ones
  let mapFits = true;
  let terrainFits = true;
  let satelliteFits = withSatellite;
  for (let z = MIN_PACK_ZOOM; z <= MAX_SATELLITE_ZOOM; z++) {
    if (z <= MAX_MAP_ZOOM && mapFits) {
      mapFits = addLevel(mapLevel(z), z);
      if (mapFits) deepest.map = z;
    }
    if (z < MAX_TERRAIN_ZOOM && terrainFits) terrainFits = addLevel(terrainLevel(z), z);
    if (satelliteFits) {
      satelliteFits = addLevel(satelliteLevel(z), z);
      if (satelliteFits) deepest.satellite = z;
    }
  }
  // Last, because the level before already shows single slopes
  if (terrainFits) addLevel(terrainLevel(MAX_TERRAIN_ZOOM), MAX_TERRAIN_ZOOM);

  return {
    bbox,
    zooms: Array.from(usedZooms).sort((a, b) => a - b),
    tiles,
    isDetailed: deepest.map === MAX_MAP_ZOOM && (!withSatellite || deepest.satellite >= DETAILED_SATELLITE_ZOOM),
  };
}

/** Trails are saved a little further than the map, because a tour to a place in it can start outside. */
const TRAIL_MARGIN_DEG = 0.1;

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

  const online = isDeviceOnline();
  if (!online) throw new Error('No internet connection. Connect and try again.');
  // Without this, browsers may delete the saved map when space runs low
  void navigator.storage?.persist?.().catch(() => false);

  const [west, south, east, north] = plan.bbox;
  const bundled = isNativeApp()
    ? []
    : [
        ...bundledTileUrls(
          ['ski', 'hiking'],
          computeTileListForBbox(plan.bbox, [BUNDLED_MIN_ZOOM, 9, 10, BUNDLED_MAX_ZOOM], 2000)
        ),
        ...trailTileUrls([west - TRAIL_MARGIN_DEG, south - TRAIL_MARGIN_DEG, east + TRAIL_MARGIN_DEG, north + TRAIL_MARGIN_DEG]),
        driveFileUrl(),
        hutViewsUrl(),
      ];
  const snow = await snowMap.downloads(
    computeTileListForBbox(plan.bbox, Array.from({ length: SNOW_MAP_MAX_ZOOM - SNOW_MAP_MIN_ZOOM + 1 }, (_, i) => SNOW_MAP_MIN_ZOOM + i), 2000)
  );
  const stations = await stationStore.downloads();
  const total = plan.tiles.length + bundled.length + snow.length + stations.length;
  let done = 0;
  let cached = 0;
  let bytesDownloaded = 0;

  const progress = (phase: OfflineDownloadProgress['phase'], message: string) =>
    opts.onProgress?.({
      packId: opts.id,
      phase,
      done,
      total,
      cached,
      failed: done - cached,
      bytesDownloaded,
      message,
    });
  const mb = () => `${(bytesDownloaded / (1024 * 1024)).toFixed(1)} MB`;
  progress('tiles', 'Starting…');

  type Job = () => Promise<number>;
  const jobs: Job[] = [
    ...plan.tiles.map((tile) => async () => {
      const res = await fetchTileNetworkFirst(tile.url, {
        online,
        fallbackUrl: tile.fallbackUrl,
        timeoutMs: 8000,
        packId: opts.id,
      });
      // An already saved tile is kept for this map too
      if (res.fromCache) await putTileRecord(tile.url, res.data, res.contentType, opts.id);
      return res.data.byteLength;
    }),
    ...bundled.map((url) => () => saveBundledTile(url)),
    ...snow,
    ...stations,
  ];

  /** Runs a few downloads at a time and returns those that failed. */
  const run = async (queue: Job[]): Promise<Job[]> => {
    const failedJobs: Job[] = [];
    const next = async (): Promise<void> => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        try {
          // In two steps: `+=` would forget what the other downloads added during the wait
          const bytes = await job();
          bytesDownloaded += bytes;
          cached += 1;
        } catch (err) {
          if (err instanceof OfflineStorageFullError) {
            queue.length = 0;
            throw err;
          }
          failedJobs.push(job);
        }
        done += 1;
        progress('tiles', `${Math.round((done / total) * 100)}% · ${mb()}`);
      }
    };
    // All of them have to end first, or a tile could still be saved after the cleanup below
    const ends = await Promise.allSettled(Array.from({ length: 6 }, next));
    for (const end of ends) if (end.status === 'rejected') throw end.reason;
    return failedJobs;
  };

  try {
    const missed = await run(jobs);
    if (missed.length > 0) {
      done -= missed.length;
      await run(missed);
    }
    if (cached === 0) throw new Error('Download failed. Check your connection and try again.');
  } catch (err) {
    // An older version of this map stays usable, a new one would only take up space
    if (!(await listOfflinePacks()).some((p) => p.id === opts.id)) await deleteOfflinePack(opts.id);
    throw err;
  }
  const failed = total - cached;

  let hasWeather = false;
  if (opts.prefetchWeather) {
    progress('weather', 'Saving the weather forecast. This can take a minute or two…');
    try {
      hasWeather = await opts.prefetchWeather();
    } catch {
      hasWeather = false;
    }
  }

  let hasAvalanche = false;
  if (opts.prefetchAvalanche) {
    progress('avalanche', 'Saving the avalanche bulletins…');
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

  progress('done', mb());

  return { pack, cached, failed, total, bytesDownloaded, isDetailed: plan.isDetailed };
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
