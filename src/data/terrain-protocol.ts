import { addProtocol } from 'maplibre-gl';
import { slabsExposureToRgba, slopeAngleToRgba } from '../config/scales';
import type { SlabsRegionSummary, WorkerSnowGrid } from '../types';
import {
  EMPTY_TILE_RESPONSE,
  rgbaToMapLibreTile,
  type MapLibreTileData,
} from '../utils/tile-image';
import type {
  TerrainWorkerRequest,
  TerrainWorkerResponse,
} from '../workers/terrain-worker';
import {
  computeSlopeAndAspect,
  DemTileCache,
  lngLatToTilePixel,
  metersPerPixelAtLat,
  tileYToLat,
} from './dem';
import {
  aspectDegToSector,
  blendRegionsAtPoint,
  computeDce,
  computeSlabs1LR,
  computeSnowlineMask,
} from './slabs';

interface TileStats {
  min: number;
  max: number;
  hasData: boolean;
}

interface PendingRequest {
  mode: 'slope' | 'slabs';
  z: number;
  x: number;
  y: number;
  signal?: AbortSignal;
  resolve: (value: { data: MapLibreTileData }) => void;
  reject: (reason?: unknown) => void;
  statsKey: string;
  cleanupAbort?: () => void;
}

interface StoredSlabsState {
  regions: SlabsRegionSummary[];
  period: 'am' | 'pm';
  snowlineMaskEnabled: boolean;
  snowGrid: WorkerSnowGrid | null;
}

const MAX_STATS_ENTRIES = 512;
const FALLBACK_TILE_SIZE = 128;

function tileXToLng(x: number, z: number): number {
  return (x / Math.pow(2, z)) * 360 - 180;
}

function sampleSnowGridFallback(
  grid: WorkerSnowGrid | null,
  lng: number,
  lat: number
): number | null {
  if (!grid || grid.cols < 2 || grid.rows < 2) return null;
  const [west, south, east, north] = grid.bbox;
  if (lng < west || lng > east || lat < south || lat > north) return null;

  const fx = ((lng - west) / (east - west)) * (grid.cols - 1);
  const fy = ((lat - south) / (north - south)) * (grid.rows - 1);
  const x0 = Math.max(0, Math.min(grid.cols - 2, Math.floor(fx)));
  const y0 = Math.max(0, Math.min(grid.rows - 2, Math.floor(fy)));
  const tx = fx - x0;
  const ty = fy - y0;

  const i00 = y0 * grid.cols + x0;
  const v00 = grid.snowDepthCm[i00];
  const v10 = grid.snowDepthCm[i00 + 1];
  const v01 = grid.snowDepthCm[i00 + grid.cols];
  const v11 = grid.snowDepthCm[i00 + grid.cols + 1];

  const v0 = v00 + (v10 - v00) * tx;
  const v1 = v01 + (v11 - v01) * tx;
  return v0 + (v1 - v0) * ty;
}

export class TerrainProtocolManager {
  private worker: Worker | null = null;
  private workerDisabled = false;
  private registered = false;
  private nextRequestId = 1;
  private slabsVersion = 1;
  private pending = new Map<number, PendingRequest>();
  private tileStats = new Map<string, TileStats>();
  private latestSlabsState: StoredSlabsState | null = null;
  private readonly demCache: DemTileCache;
  private online = typeof navigator === 'undefined' ? true : navigator.onLine !== false;

  constructor(demCache?: DemTileCache) {
    this.demCache = demCache ?? new DemTileCache(64);
  }

  private disableWorkerAndFallback(): void {
    this.workerDisabled = true;
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // Ignore terminate errors
      }
      this.worker = null;
    }

    const toRetry = Array.from(this.pending.values());
    this.pending.clear();
    for (const req of toRetry) {
      req.cleanupAbort?.();
      if (req.signal?.aborted) {
        req.reject(new DOMException('Tile request aborted', 'AbortError'));
        continue;
      }
      this.renderTileMainThread(req.mode, req.z, req.x, req.y, req.statsKey, req.signal).then(
        req.resolve,
        req.reject
      );
    }
  }

  private ensureWorker(): Worker | null {
    if (this.workerDisabled) return null;
    if (this.worker) return this.worker;
    if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') {
      this.workerDisabled = true;
      return null;
    }

    let worker: Worker;
    try {
      worker = new Worker(new URL('../workers/terrain-worker.ts', import.meta.url), {
        type: 'module',
      });
    } catch {
      this.workerDisabled = true;
      return null;
    }

    worker.onmessage = (event: MessageEvent<TerrainWorkerResponse>) => {
      const msg = event.data;
      const req = this.pending.get(msg.id);
      if (!req) return;
      this.pending.delete(msg.id);

      if (req.signal?.aborted) {
        req.cleanupAbort?.();
        req.reject(new DOMException('Tile request aborted', 'AbortError'));
        return;
      }

      if (msg.type === 'tileResult') {
        this.putStats(req.statsKey, {
          min: msg.minVal,
          max: msg.maxVal,
          hasData: msg.hasData,
        });

        if (!msg.rgba || !msg.hasData) {
          req.cleanupAbort?.();
          req.resolve(EMPTY_TILE_RESPONSE());
          return;
        }

        rgbaToMapLibreTile(
          new Uint8ClampedArray(msg.rgba),
          msg.width,
          msg.height,
          req.signal
        ).then(
          (res) => {
            req.cleanupAbort?.();
            req.resolve(res);
          },
          (err) => {
            req.cleanupAbort?.();
            req.reject(err);
          }
        );
      } else if (msg.error === 'OFFSCREEN_UNSUPPORTED') {
        // Re-enqueue this request and permanently fall back to main thread (e.g. older iOS Safari)
        this.pending.set(msg.id, req);
        this.disableWorkerAndFallback();
      } else {
        req.cleanupAbort?.();
        req.reject(new Error(msg.error));
      }
    };

    worker.onerror = () => {
      this.disableWorkerAndFallback();
    };

    this.worker = worker;

    const onlineMsg: TerrainWorkerRequest = {
      type: 'setOnlineStatus',
      online: this.online,
    };
    worker.postMessage(onlineMsg);

    if (this.latestSlabsState) {
      this.postSlabsState(worker, this.latestSlabsState);
    }

    return worker;
  }

  setOnlineStatus(online: boolean): void {
    this.online = online;
    if (this.worker) {
      const msg: TerrainWorkerRequest = { type: 'setOnlineStatus', online };
      this.worker.postMessage(msg);
    }
  }

  private postSlabsState(worker: Worker, state: StoredSlabsState): void {
    const msg: TerrainWorkerRequest = {
      type: 'setSlabsState',
      regions: state.regions,
      period: state.period,
      snowlineMaskEnabled: state.snowlineMaskEnabled,
      snowGrid: state.snowGrid,
    };
    worker.postMessage(msg);
  }

  private putStats(key: string, stats: TileStats): void {
    this.tileStats.delete(key);
    this.tileStats.set(key, stats);
    if (this.tileStats.size > MAX_STATS_ENTRIES) {
      const oldest = this.tileStats.keys().next().value;
      if (oldest !== undefined) this.tileStats.delete(oldest);
    }
  }

  /**
   * Main-thread fallback for browsers where ES module Workers or OffscreenCanvas
   * are unavailable or fail (e.g. older iOS Safari / restricted WebViews).
   */
  private async renderTileMainThread(
    mode: 'slope' | 'slabs',
    z: number,
    x: number,
    y: number,
    statsKey: string,
    signal?: AbortSignal
  ): Promise<{ data: MapLibreTileData }> {
    if (signal?.aborted) {
      throw new DOMException('Tile request aborted', 'AbortError');
    }

    const tileSize = FALLBACK_TILE_SIZE;

    if (mode === 'slabs') {
      const state = this.latestSlabsState;
      if (!state || state.regions.length === 0) {
        this.putStats(statsKey, { min: 0, max: 0, hasData: false });
        return EMPTY_TILE_RESPONSE();
      }

      const west = tileXToLng(x, z);
      const east = tileXToLng(x + 1, z);
      const north = tileYToLat(y, z);
      const south = tileYToLat(y + 1, z);

      const matching = state.regions.filter((r) => {
        const [rw, rs, re, rn] = r.bbox;
        return rw - 0.03 <= east && re + 0.03 >= west && rs - 0.03 <= north && rn + 0.03 >= south;
      });
      if (matching.length === 0) {
        this.putStats(statsKey, { min: 0, max: 0, hasData: false });
        return EMPTY_TILE_RESPONSE();
      }

      const tile = await this.demCache.getTile(z, x, y, signal);
      if (signal?.aborted) throw new DOMException('Tile request aborted', 'AbortError');

      const centerLat = tileYToLat(y + 0.5, z);
      const mpp = metersPerPixelAtLat(centerLat, z, tile.size);
      const rgba = new Uint8ClampedArray(tileSize * tileSize * 4);
      let minVal = Infinity;
      let maxVal = -Infinity;
      let hasData = false;

      const step = tile.size / tileSize;
      for (let py = 0; py < tileSize; py++) {
        const lat = tileYToLat(y + (py + 0.5) / tileSize, z);
        const sy = Math.min(tile.size - 1, Math.floor((py + 0.5) * step));
        const outRow = py * tileSize;

        for (let px = 0; px < tileSize; px++) {
          const lng = west + ((px + 0.5) / tileSize) * (east - west);
          const blended = blendRegionsAtPoint(matching, lng, lat, state.period);
          if (!blended) continue;

          const sx = Math.min(tile.size - 1, Math.floor((px + 0.5) * step));
          const sample = computeSlopeAndAspect(tile.elevations, tile.size, tile.size, sx, sy, mpp);
          const minDisplay = blended.dangerLevel >= 5 ? 22 : 26;
          if (sample.slopeDeg < minDisplay) continue;

          const aof = blended.aspectWeights[aspectDegToSector(sample.aspectDeg)];
          const dceM = computeDce(
            sample.elevation,
            blended.criticalElevationM,
            blended.elevationDirection
          );
          const slabs = computeSlabs1LR({
            msa40Deg: sample.slopeDeg,
            elevationM: sample.elevation,
            dangerLevel: blended.dangerLevel,
            dceM,
            aof,
          });

          let maskFactor = 1;
          if (state.snowlineMaskEnabled && state.snowGrid) {
            const snowDepthCm = sampleSnowGridFallback(state.snowGrid, lng, lat);
            maskFactor = computeSnowlineMask(snowDepthCm, sample.aspectDeg, true);
          }

          const [r, g, b, a] = slabsExposureToRgba(
            slabs.exposureScore,
            sample.slopeDeg,
            blended.dangerLevel,
            true,
            maskFactor
          );
          if (a > 0) {
            const p = (outRow + px) * 4;
            rgba[p] = r;
            rgba[p + 1] = g;
            rgba[p + 2] = b;
            rgba[p + 3] = a;
            if (slabs.exposureScore < minVal) minVal = slabs.exposureScore;
            if (slabs.exposureScore > maxVal) maxVal = slabs.exposureScore;
            hasData = true;
          }
        }
      }

      this.putStats(statsKey, {
        min: hasData ? minVal : 0,
        max: hasData ? maxVal : 0,
        hasData,
      });

      if (!hasData) return EMPTY_TILE_RESPONSE();
      return rgbaToMapLibreTile(rgba, tileSize, tileSize, signal);
    }

    // Slope main-thread fallback
    const tile = await this.demCache.getTile(z, x, y, signal);
    if (signal?.aborted) throw new DOMException('Tile request aborted', 'AbortError');

    const centerLat = tileYToLat(y + 0.5, z);
    const mpp = metersPerPixelAtLat(centerLat, z, tile.size);
    const rgba = new Uint8ClampedArray(tileSize * tileSize * 4);
    let minVal = Infinity;
    let maxVal = -Infinity;
    let hasVisible = false;

    const step = tile.size / tileSize;
    for (let py = 0; py < tileSize; py++) {
      const sy = Math.min(tile.size - 1, Math.floor((py + 0.5) * step));
      const outRow = py * tileSize;
      for (let px = 0; px < tileSize; px++) {
        const sx = Math.min(tile.size - 1, Math.floor((px + 0.5) * step));
        const sample = computeSlopeAndAspect(tile.elevations, tile.size, tile.size, sx, sy, mpp);
        if (sample.slopeDeg < minVal) minVal = sample.slopeDeg;
        if (sample.slopeDeg > maxVal) maxVal = sample.slopeDeg;

        const [r, g, b, a] = slopeAngleToRgba(sample.slopeDeg);
        if (a > 0) {
          const p = (outRow + px) * 4;
          rgba[p] = r;
          rgba[p + 1] = g;
          rgba[p + 2] = b;
          rgba[p + 3] = a;
          hasVisible = true;
        }
      }
    }

    this.putStats(statsKey, {
      min: Number.isFinite(minVal) ? minVal : 0,
      max: Number.isFinite(maxVal) ? maxVal : 0,
      hasData: Number.isFinite(minVal),
    });

    if (!hasVisible) return EMPTY_TILE_RESPONSE();
    return rgbaToMapLibreTile(rgba, tileSize, tileSize, signal);
  }

  private requestTile(
    mode: 'slope' | 'slabs',
    z: number,
    x: number,
    y: number,
    signal?: AbortSignal
  ): Promise<{ data: MapLibreTileData }> {
    if (signal?.aborted) {
      return Promise.reject(new DOMException('Tile request aborted', 'AbortError'));
    }

    const statsMode = mode === 'slope' ? 'slope' : 'avalanche-detail';
    const statsKey = `${statsMode}:${z}/${x}/${y}`;

    const worker = this.ensureWorker();
    if (!worker) {
      return this.renderTileMainThread(mode, z, x, y, statsKey, signal);
    }

    const id = this.nextRequestId++;

    return new Promise((resolve, reject) => {
      let cleanupAbort: (() => void) | undefined;
      if (signal) {
        const onAbort = () => {
          this.pending.delete(id);
          if (this.worker) {
            const cancelMsg: TerrainWorkerRequest = { type: 'cancelTile', id };
            this.worker.postMessage(cancelMsg);
          }
          reject(new DOMException('Tile request aborted', 'AbortError'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }

      this.pending.set(id, {
        mode,
        z,
        x,
        y,
        signal,
        resolve,
        reject,
        statsKey,
        cleanupAbort,
      });

      const msg: TerrainWorkerRequest = {
        type: 'renderTile',
        id,
        mode,
        z,
        x,
        y,
      };
      worker.postMessage(msg);
    });
  }

  register(): void {
    if (this.registered) return;
    this.registered = true;

    addProtocol('slope', (params, abortController) => {
      const match = params.url.match(/^slope:\/\/(\d+)\/(\d+)\/(\d+)/);
      if (!match) {
        return Promise.reject(new Error(`Invalid slope tile URL: ${params.url}`));
      }
      return this.requestTile(
        'slope',
        Number(match[1]),
        Number(match[2]),
        Number(match[3]),
        abortController.signal
      );
    });

    addProtocol('slabs', (params, abortController) => {
      const match = params.url.match(/^slabs:\/\/v\d+\/(\d+)\/(\d+)\/(\d+)/);
      if (!match) {
        return Promise.reject(new Error(`Invalid slabs tile URL: ${params.url}`));
      }
      return this.requestTile(
        'slabs',
        Number(match[1]),
        Number(match[2]),
        Number(match[3]),
        abortController.signal
      );
    });
  }

  updateSlabsState(
    regions: SlabsRegionSummary[],
    period: 'am' | 'pm',
    snowlineMaskEnabled: boolean,
    snowGrid: WorkerSnowGrid | null
  ): number {
    this.latestSlabsState = {
      regions,
      period,
      snowlineMaskEnabled,
      snowGrid,
    };
    this.slabsVersion += 1;

    // Clear stale SLABS tile stats so viewport range reflects new bulletin/period/snowline
    for (const key of Array.from(this.tileStats.keys())) {
      if (key.startsWith('avalanche-detail:')) {
        this.tileStats.delete(key);
      }
    }

    if (this.worker) {
      this.postSlabsState(this.worker, this.latestSlabsState);
    }

    return this.slabsVersion;
  }

  getSlabsVersion(): number {
    return this.slabsVersion;
  }

  getViewportRange(
    mode: 'slope' | 'avalanche-detail',
    bbox: [number, number, number, number],
    zoom: number
  ): { min: number; max: number } | null {
    const [west, south, east, north] = bbox;
    const baseZ = Math.max(0, Math.min(14, Math.round(zoom)));
    const candidateZooms = [baseZ, baseZ - 1, baseZ + 1, baseZ - 2].filter(
      (z, idx, arr) => z >= 0 && z <= 14 && arr.indexOf(z) === idx
    );

    for (const z of candidateZooms) {
      const nw = lngLatToTilePixel(west, north, z, 256);
      const se = lngLatToTilePixel(east, south, z, 256);
      const xMin = Math.min(nw.x, se.x);
      const xMax = Math.max(nw.x, se.x);
      const yMin = Math.min(nw.y, se.y);
      const yMax = Math.max(nw.y, se.y);

      let min = Infinity;
      let max = -Infinity;
      let found = false;

      for (let x = xMin; x <= xMax; x++) {
        for (let y = yMin; y <= yMax; y++) {
          const stats = this.tileStats.get(`${mode}:${z}/${x}/${y}`);
          if (stats && stats.hasData) {
            if (stats.min < min) min = stats.min;
            if (stats.max > max) max = stats.max;
            found = true;
          }
        }
      }

      if (found) {
        return { min, max };
      }
    }

    return null;
  }

  dispose(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    for (const req of this.pending.values()) {
      req.cleanupAbort?.();
      req.reject(new Error('TerrainProtocolManager disposed'));
    }
    this.pending.clear();
  }
}
