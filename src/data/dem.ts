import { DEM_FALLBACK_TILES, DEM_PRIMARY_TILES } from '../config/alps';
import type { DemSample, TourProfilePoint, TourWaypoint } from '../types';
import { decodeBlobToImageSource } from '../utils/tile-image';
import { fetchTileNetworkFirst, type TileFetchResult } from './offline-store';

let demOnlineChecker: () => boolean = () =>
  typeof navigator === 'undefined' ? true : navigator.onLine !== false;

export function setDemOnlineChecker(fn: () => boolean): void {
  demOnlineChecker = fn;
}

const EARTH_CIRCUMFERENCE = 40075016.68557849;
const CARDINALS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;

export function decodeTerrarium(r: number, g: number, b: number): number {
  return r * 256 + g + b / 256 - 32768;
}

export function metersPerPixelAtLat(lat: number, z: number, tileSize: number): number {
  const rad = (lat * Math.PI) / 180;
  return (EARTH_CIRCUMFERENCE * Math.cos(rad)) / (Math.pow(2, z) * tileSize);
}

export function tileYToLat(y: number, z: number): number {
  const n = Math.PI - (2 * Math.PI * y) / Math.pow(2, z);
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

export function lngLatToTilePixel(
  lng: number,
  lat: number,
  z: number,
  tileSize: number
): { x: number; y: number; px: number; py: number } {
  const scale = Math.pow(2, z);
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const latRad = (clampedLat * Math.PI) / 180;

  const worldX = ((lng + 180) / 360) * scale;
  const worldY =
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * scale;

  const x = Math.floor(worldX);
  const y = Math.floor(worldY);
  const px = Math.min(tileSize - 1, Math.max(0, Math.floor((worldX - x) * tileSize)));
  const py = Math.min(tileSize - 1, Math.max(0, Math.floor((worldY - y) * tileSize)));

  return { x, y, px, py };
}

export function aspectDegToCardinal(deg: number): string {
  const normalized = ((deg % 360) + 360) % 360;
  const idx = Math.round(normalized / 45) % 8;
  return CARDINALS[idx];
}

export function computeSlopeAndAspect(
  elevations: Float32Array,
  width: number,
  height: number,
  px: number,
  py: number,
  metersPerPixel: number
): { elevation: number; slopeDeg: number; aspectDeg: number; aspectCardinal: string } {
  const clampX = (x: number) => (x < 0 ? 0 : x >= width ? width - 1 : x);
  const clampY = (y: number) => (y < 0 ? 0 : y >= height ? height - 1 : y);

  const at = (x: number, y: number) => elevations[clampY(y) * width + clampX(x)];

  const e = at(px, py);
  const a = at(px - 1, py - 1);
  const b = at(px, py - 1);
  const c = at(px + 1, py - 1);
  const d = at(px - 1, py);
  const f = at(px + 1, py);
  const g = at(px - 1, py + 1);
  const h = at(px, py + 1);
  const i = at(px + 1, py + 1);

  const denom = 8 * metersPerPixel;
  // Positive x is East, positive y is South in Web Mercator tile coordinates
  const dzdx = (c + 2 * f + i - (a + 2 * d + g)) / denom;
  const dzdy = (g + 2 * h + i - (a + 2 * b + c)) / denom;

  const slopeRad = Math.atan(Math.sqrt(dzdx * dzdx + dzdy * dzdy));
  const slopeDeg = (slopeRad * 180) / Math.PI;

  // Downhill direction vector: (-dzdx east, +dzdy north since y points south)
  const downhillEast = -dzdx;
  const downhillNorth = dzdy;
  let aspectDeg = 0;
  if (Math.abs(downhillEast) > 1e-6 || Math.abs(downhillNorth) > 1e-6) {
    aspectDeg = (Math.atan2(downhillEast, downhillNorth) * 180) / Math.PI;
    if (aspectDeg < 0) aspectDeg += 360;
  }

  return {
    elevation: e,
    slopeDeg,
    aspectDeg,
    aspectCardinal: slopeDeg < 1.5 ? 'Flat' : aspectDegToCardinal(aspectDeg),
  };
}

/** How many zoom levels up a saved tile is looked for when the wanted one is not saved. */
const MAX_LEVELS_UP = 6;

/**
 * The part of a coarser tile that lies below the tile z/x/y, `up` levels further in,
 * smoothly resampled so that slopes show no steps.
 */
export function elevationsFromParent(
  parent: Float32Array,
  parentSize: number,
  up: number,
  x: number,
  y: number,
  outSize: number
): Float32Array {
  const span = 2 ** up;
  const step = parentSize / span / outSize;
  const left = ((x % span) / span) * parentSize;
  const top = ((y % span) / span) * parentSize;
  const max = parentSize - 1;
  const clamp = (v: number) => (v < 0 ? 0 : v > max ? max : v);
  const out = new Float32Array(outSize * outSize);
  for (let j = 0; j < outSize; j++) {
    const sy = clamp(top + (j + 0.5) * step - 0.5);
    const y0 = Math.floor(sy);
    const y1 = Math.min(max, y0 + 1);
    const fy = sy - y0;
    for (let i = 0; i < outSize; i++) {
      const sx = clamp(left + (i + 0.5) * step - 0.5);
      const x0 = Math.floor(sx);
      const x1 = Math.min(max, x0 + 1);
      const fx = sx - x0;
      const upper = parent[y0 * parentSize + x0] * (1 - fx) + parent[y0 * parentSize + x1] * fx;
      const lower = parent[y1 * parentSize + x0] * (1 - fx) + parent[y1 * parentSize + x1] * fx;
      out[j * outSize + i] = upper * (1 - fy) + lower * fy;
    }
  }
  return out;
}

/** The closest coarser terrain tile saved on this device, for places zoomed in further than what is saved. */
export async function findSavedParentDem(
  z: number,
  x: number,
  y: number
): Promise<{ up: number; tile: TileFetchResult } | null> {
  for (let up = 1; up <= Math.min(MAX_LEVELS_UP, z); up++) {
    const at = [z - up, x >> up, y >> up] as const;
    const tile = await fetchTileNetworkFirst(fillTemplate(DEM_PRIMARY_TILES[0], ...at), {
      online: false,
      fallbackUrl: fillTemplate(DEM_FALLBACK_TILES[0], ...at),
    }).catch(() => null);
    if (tile) return { up, tile };
  }
  return null;
}

export interface DemTile {
  z: number;
  x: number;
  y: number;
  size: number;
  elevations: Float32Array;
}

function fillTemplate(template: string, z: number, x: number, y: number): string {
  return template.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
}

let sharedDemCanvas: HTMLCanvasElement | null = null;
let sharedDemCtx: CanvasRenderingContext2D | null = null;

function isImageBitmapObj(src: ImageBitmap | HTMLImageElement): src is ImageBitmap {
  return typeof ImageBitmap !== 'undefined' && src instanceof ImageBitmap;
}

function decodeBitmapToElevations(source: ImageBitmap | HTMLImageElement): DemTileData {
  const width = isImageBitmapObj(source) ? source.width : source.naturalWidth || source.width;
  const height = isImageBitmapObj(source) ? source.height : source.naturalHeight || source.height;

  if (!sharedDemCanvas) {
    sharedDemCanvas = document.createElement('canvas');
  }
  if (sharedDemCanvas.width !== width || sharedDemCanvas.height !== height) {
    sharedDemCanvas.width = width;
    sharedDemCanvas.height = height;
    sharedDemCtx = sharedDemCanvas.getContext('2d', { willReadFrequently: true });
  } else if (!sharedDemCtx) {
    sharedDemCtx = sharedDemCanvas.getContext('2d', { willReadFrequently: true });
  }

  const ctx = sharedDemCtx;
  if (!ctx) {
    if (isImageBitmapObj(source)) source.close();
    throw new Error('Could not acquire 2D canvas context to decode DEM tile');
  }

  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(source, 0, 0, width, height);
  const { data } = ctx.getImageData(0, 0, width, height);
  if (isImageBitmapObj(source)) source.close();

  const elevations = new Float32Array(width * height);
  for (let idx = 0, p = 0; idx < elevations.length; idx++, p += 4) {
    elevations[idx] = decodeTerrarium(data[p], data[p + 1], data[p + 2]);
  }

  return { size: width, elevations };
}

interface DemTileData {
  size: number;
  elevations: Float32Array;
}

interface InflightDemEntry {
  promise: Promise<DemTile>;
  controller: AbortController;
  waiters: number;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Tile request aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Tile request aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class DemTileCache {
  private readonly maxEntries: number;
  private readonly cache = new Map<string, DemTile>();
  private readonly inflight = new Map<string, InflightDemEntry>();
  /** Made from coarser tiles although online: not kept, so that real detail replaces them. */
  private readonly makeshift = new WeakSet<DemTile>();

  constructor(maxEntries = 96) {
    this.maxEntries = maxEntries;
  }

  private key(z: number, x: number, y: number): string {
    return `${z}/${x}/${y}`;
  }

  /** Forgets terrain that was made from coarser tiles during an outage. */
  clear(): void {
    this.cache.clear();
  }

  private touch(key: string, value: DemTile): void {
    this.cache.delete(key);
    this.cache.set(key, value);
    if (this.cache.size > this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
  }

  async getTile(z: number, x: number, y: number, signal?: AbortSignal): Promise<DemTile> {
    if (signal?.aborted) {
      throw new DOMException('Tile request aborted', 'AbortError');
    }

    const key = this.key(z, x, y);
    const cached = this.cache.get(key);
    if (cached) {
      this.touch(key, cached);
      return cached;
    }

    let entry = this.inflight.get(key);
    if (!entry) {
      const controller = new AbortController();
      const promise = this.fetchAndDecode(z, x, y, controller.signal)
        .then((tile) => {
          if (!this.makeshift.has(tile)) this.touch(key, tile);
          return tile;
        })
        .finally(() => {
          if (this.inflight.get(key) === entry) {
            this.inflight.delete(key);
          }
        });
      entry = { promise, controller, waiters: 0 };
      this.inflight.set(key, entry);
    }

    const currentEntry = entry;
    currentEntry.waiters += 1;

    if (!signal) {
      return currentEntry.promise.finally(() => {
        currentEntry.waiters = Math.max(0, currentEntry.waiters - 1);
      });
    }

    return new Promise<DemTile>((resolve, reject) => {
      let settled = false;
      const releaseWaiter = () => {
        currentEntry.waiters = Math.max(0, currentEntry.waiters - 1);
        if (currentEntry.waiters === 0) {
          currentEntry.controller.abort();
          if (this.inflight.get(key) === currentEntry) {
            this.inflight.delete(key);
          }
        }
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        releaseWaiter();
        reject(new DOMException('Tile request aborted', 'AbortError'));
      };

      signal.addEventListener('abort', onAbort, { once: true });

      currentEntry.promise.then(
        (tile) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          currentEntry.waiters = Math.max(0, currentEntry.waiters - 1);
          resolve(tile);
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          currentEntry.waiters = Math.max(0, currentEntry.waiters - 1);
          reject(err);
        }
      );
    });
  }

  private async fetchAndDecode(
    z: number,
    x: number,
    y: number,
    signal?: AbortSignal
  ): Promise<DemTile> {
    const decode = async (res: TileFetchResult) => {
      const blob = new Blob([res.data], { type: res.contentType });
      return decodeBitmapToElevations(await decodeBlobToImageSource(blob));
    };
    const primaryUrl = fillTemplate(DEM_PRIMARY_TILES[0], z, x, y);
    const fallbackUrl = fillTemplate(DEM_FALLBACK_TILES[0], z, x, y);

    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) {
        await abortableDelay(200, signal);
      }
      try {
        const res = await fetchTileNetworkFirst(primaryUrl, {
          online: demOnlineChecker(),
          signal,
          fallbackUrl,
          timeoutMs: 6500,
        });
        return { z, x, y, ...(await decode(res)) };
      } catch (err) {
        if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        lastErr = err;
        if (!demOnlineChecker() || (err instanceof Error && err.message.includes('HTTP 404'))) {
          break;
        }
      }
    }
    const parent = await findSavedParentDem(z, x, y);
    if (parent) {
      const { size, elevations } = await decode(parent.tile);
      const tile = { z, x, y, size, elevations: elevationsFromParent(elevations, size, parent.up, x, y, size) };
      if (demOnlineChecker()) this.makeshift.add(tile);
      return tile;
    }
    throw lastErr ?? new Error(`Failed to load DEM tile ${z}/${x}/${y}`);
  }

  /** Fast synchronous lookup if tile is already cached (used on mousemove). */
  sampleCached(lng: number, lat: number, preferZoom = 13): DemSample | null {
    for (let z = Math.min(14, Math.max(8, Math.round(preferZoom))); z >= 8; z--) {
      for (const size of [512, 256]) {
        const { x, y, px, py } = lngLatToTilePixel(lng, lat, z, size);
        const tile = this.cache.get(this.key(z, x, y));
        if (tile && tile.size === size) {
          const mpp = metersPerPixelAtLat(lat, z, tile.size);
          const result = computeSlopeAndAspect(tile.elevations, tile.size, tile.size, px, py, mpp);
          return { lng, lat, ...result };
        }
      }
    }
    return null;
  }

  async samplePoint(lng: number, lat: number, zoom = 13): Promise<DemSample> {
    const z = Math.min(14, Math.max(8, Math.round(zoom)));
    // Tile index depends only on (lng, lat, z), independent of tileSize
    const { x, y } = lngLatToTilePixel(lng, lat, z, 512);
    const tile = await this.getTile(z, x, y);
    const { px, py } = lngLatToTilePixel(lng, lat, z, tile.size);
    const mpp = metersPerPixelAtLat(lat, z, tile.size);
    const result = computeSlopeAndAspect(tile.elevations, tile.size, tile.size, px, py, mpp);
    return { lng, lat, ...result };
  }

  async sampleRouteProfile(
    waypoints: TourWaypoint[],
    stepMeters = 80
  ): Promise<TourProfilePoint[]> {
    if (waypoints.length === 0) return [];
    if (waypoints.length === 1) {
      return [
        {
          distanceM: 0,
          lng: waypoints[0].lng,
          lat: waypoints[0].lat,
          elevation: waypoints[0].elevation,
          slopeDeg: waypoints[0].slopeDeg,
        },
      ];
    }

    const rawPoints: Array<{ distanceM: number; lng: number; lat: number }> = [];
    let cumDist = 0;

    for (let i = 0; i < waypoints.length - 1; i++) {
      const a = waypoints[i];
      const b = waypoints[i + 1];
      const segLen = haversineMeters(a.lat, a.lng, b.lat, b.lng);
      const steps = Math.max(1, Math.min(120, Math.ceil(segLen / stepMeters)));
      const startStep = i === 0 ? 0 : 1;

      for (let s = startStep; s <= steps; s++) {
        const t = s / steps;
        rawPoints.push({
          distanceM: cumDist + segLen * t,
          lng: a.lng + (b.lng - a.lng) * t,
          lat: a.lat + (b.lat - a.lat) * t,
        });
      }
      cumDist += segLen;
    }

    // Cap total sample points to keep DEM requests snappy
    const stride = rawPoints.length > 220 ? Math.ceil(rawPoints.length / 220) : 1;
    const sampled = rawPoints.filter((_, idx) => idx === 0 || idx === rawPoints.length - 1 || idx % stride === 0);

    // Preload unique tiles in parallel
    const uniqueTiles = new Map<string, [number, number]>();
    for (const pt of sampled) {
      const { x, y } = lngLatToTilePixel(pt.lng, pt.lat, 13, 512);
      uniqueTiles.set(`${x}/${y}`, [x, y]);
    }
    await Promise.allSettled(
      Array.from(uniqueTiles.values()).map(([x, y]) => this.getTile(13, x, y))
    );

    const profile: TourProfilePoint[] = [];
    for (const pt of sampled) {
      const hit = this.sampleCached(pt.lng, pt.lat, 13);
      if (hit) {
        profile.push({
          distanceM: pt.distanceM,
          lng: pt.lng,
          lat: pt.lat,
          elevation: hit.elevation,
          slopeDeg: hit.slopeDeg,
        });
      }
    }
    return profile;
  }
}

export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371008.8;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}
