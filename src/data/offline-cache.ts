import { BASEMAP_SOURCES, DEM_PRIMARY_TILES } from '../config/alps';
import type { BasemapId } from '../types';

export const OFFLINE_CACHE_NAME = 'mt-offline-v1';
export const MAX_OFFLINE_TILES = 120;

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

/**
 * Registers the offline Service Worker under the configured Vite base URL.
 */
export async function registerOfflineSw(baseUrl: string): Promise<boolean> {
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

/**
 * Computes Web Mercator XYZ tile coordinates covering `bbox` ([west, south, east, north])
 * across the specified zoom levels, capped at 120 tiles so downloads remain fast & polite.
 */
export function computeTileListForBbox(
  bbox: [number, number, number, number],
  zooms: number[]
): TileCoord[] {
  const [west, south, east, north] = bbox;
  const minLon = Math.min(west, east);
  const maxLon = Math.max(west, east);
  const minLat = Math.min(south, north);
  const maxLat = Math.max(south, north);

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
        if (tiles.length >= MAX_OFFLINE_TILES) {
          return tiles;
        }
      }
    }
  }
  return tiles;
}

function formatTileUrl(template: string, tile: TileCoord): string {
  return template
    .replace('{z}', String(tile.z))
    .replace('{x}', String(tile.x))
    .replace('{y}', String(tile.y));
}

/**
 * Pre-fetches basemap (OpenTopoMap or Esri World Imagery) + Mapterhorn DEM tiles
 * for the given bounding box into Cache Storage (`mt-offline-v1`).
 */
export async function cacheAreaForOffline(
  bbox: [number, number, number, number],
  basemap: BasemapId,
  onProgress?: (done: number, total: number) => void
): Promise<OfflineCacheResult> {
  if (typeof caches === 'undefined') {
    return { cached: 0, failed: 0, total: 0 };
  }

  const baseTiles = computeTileListForBbox(bbox, [11, 12, 13]).slice(0, 60);
  const basemapTemplates =
    basemap === 'satellite'
      ? BASEMAP_SOURCES.esriSatellite
      : BASEMAP_SOURCES.opentopomap;
  const demTemplate = DEM_PRIMARY_TILES[0];

  const urls: string[] = [];
  baseTiles.forEach((tile, idx) => {
    const basemapTpl = basemapTemplates[idx % basemapTemplates.length];
    urls.push(formatTileUrl(basemapTpl, tile));
    urls.push(formatTileUrl(demTemplate, tile));
  });

  const total = urls.length;
  if (total === 0) {
    onProgress?.(0, 0);
    return { cached: 0, failed: 0, total: 0 };
  }

  const cache = await caches.open(OFFLINE_CACHE_NAME);
  let done = 0;
  let cached = 0;
  let failed = 0;

  const concurrency = 6;
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (cursor < urls.length) {
      const url = urls[cursor++];
      try {
        const res = await fetch(url, { mode: 'cors' });
        if (res.ok || res.type === 'opaque') {
          await cache.put(url, res);
          cached++;
        } else {
          failed++;
        }
      } catch {
        failed++;
      } finally {
        done++;
        onProgress?.(done, total);
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, urls.length) }, () => worker())
  );

  return { cached, failed, total };
}

export async function getOfflineCacheStats(): Promise<OfflineCacheStats> {
  if (typeof caches === 'undefined') {
    return { tileCount: 0, supported: false };
  }
  try {
    const cache = await caches.open(OFFLINE_CACHE_NAME);
    const keys = await cache.keys();
    return { tileCount: keys.length, supported: true };
  } catch {
    return { tileCount: 0, supported: false };
  }
}

export async function clearOfflineCache(): Promise<void> {
  if (typeof caches === 'undefined') return;
  try {
    await caches.delete(OFFLINE_CACHE_NAME);
  } catch {
    // Ignore cache deletion errors
  }
}
