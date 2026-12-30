import { DEM_FALLBACK_TILES, DEM_PRIMARY_TILES } from '../config/alps';
import { decodeTerrarium, elevationsFromParent, findSavedParentDem } from '../data/dem';
import { fetchTileNetworkFirst } from '../data/offline-store';
import { drawSlabsTile, SLABS_HALO, SLABS_TILE_SIZE, slabsMeshForTile } from '../data/slabs-tile';
import { renderSlopeTile } from '../data/slope-field';
import type { SlabsRegionSummary, WorkerSnowGrid } from '../types';

export type TerrainWorkerRequest =
  | {
      type: 'setOnlineStatus';
      online: boolean;
    }
  | {
      type: 'setSlabsState';
      regions: SlabsRegionSummary[];
      period: 'am' | 'pm';
      snowlineMaskEnabled: boolean;
      snowGrid: WorkerSnowGrid | null;
    }
  | {
      type: 'renderTile';
      id: number;
      mode: 'slope' | 'slabs';
      z: number;
      x: number;
      y: number;
    }
  | {
      type: 'cancelTile';
      id: number;
    };

export type TerrainWorkerResponse =
  | {
      type: 'tileResult';
      id: number;
      rgba: ArrayBuffer | null;
      width: number;
      height: number;
      minVal: number;
      maxVal: number;
      hasData: boolean;
    }
  | {
      type: 'tileError';
      id: number;
      error: string;
    };

const TILE_SIZE = SLABS_TILE_SIZE;
const HALO = SLABS_HALO;
const PADDED_SIZE = TILE_SIZE + HALO * 2;
const MAX_DEM_CACHE = 96;

const MAX_CONCURRENT_JOBS = 4;
const NEIGHBOR_TIMEOUT_MS = 3500;

interface InflightDemWorkerEntry {
  promise: Promise<Float32Array>;
  controller: AbortController;
  waiters: Set<number>;
}

const demCache = new Map<string, Float32Array>();
const demInflight = new Map<string, InflightDemWorkerEntry>();
const reqToDemKeys = new Map<number, Set<string>>();
const cancelledIds = new Set<number>();

let slabsRegions: SlabsRegionSummary[] = [];
let slabsPeriod: 'am' | 'pm' = 'am';
let snowlineMaskEnabled = false;
let snowGrid: WorkerSnowGrid | null = null;
let deviceOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;

// Small per-size OffscreenCanvas pool prevents iOS Safari backing-store reallocation
// when alternating between 512px Mapterhorn and 256px AWS tiles
const decodeCanvasPool = new Map<
  string,
  { canvas: OffscreenCanvas; ctx: OffscreenCanvasRenderingContext2D }
>();

function fillTemplate(template: string, z: number, x: number, y: number): string {
  return template.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
}

function cachePut(key: string, elev: Float32Array): void {
  demCache.delete(key);
  demCache.set(key, elev);
  if (demCache.size > MAX_DEM_CACHE) {
    const oldest = demCache.keys().next().value;
    if (oldest !== undefined) demCache.delete(oldest);
  }
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function detachReqFromDemFetches(reqId: number): void {
  const keys = reqToDemKeys.get(reqId);
  if (!keys) return;
  reqToDemKeys.delete(reqId);
  for (const key of keys) {
    const entry = demInflight.get(key);
    if (!entry) continue;
    entry.waiters.delete(reqId);
    if (entry.waiters.size === 0) {
      entry.controller.abort();
      demInflight.delete(key);
    }
  }
}

async function decodeBlobToBitmap(blob: Blob): Promise<ImageBitmap> {
  if (typeof createImageBitmap !== 'function') {
    throw new Error('OFFSCREEN_UNSUPPORTED');
  }
  try {
    return await createImageBitmap(blob, {
      colorSpaceConversion: 'none',
      premultiplyAlpha: 'none',
    });
  } catch {
    return createImageBitmap(blob);
  }
}

/** Elevations averaged to 256 x 256 pixels, or all of them with `full`. */
function decodeBitmapToElevations(bitmap: ImageBitmap, full: boolean): Float32Array {
  const w = bitmap.width;
  const h = bitmap.height;
  if (typeof OffscreenCanvas === 'undefined') {
    bitmap.close();
    throw new Error('OFFSCREEN_UNSUPPORTED');
  }

  const sizeKey = `${w}x${h}`;
  let pooled = decodeCanvasPool.get(sizeKey);
  if (!pooled) {
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      bitmap.close();
      throw new Error('OFFSCREEN_UNSUPPORTED');
    }
    pooled = { canvas, ctx };
    decodeCanvasPool.set(sizeKey, pooled);
  }

  const { ctx } = pooled;
  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(bitmap, 0, 0);
  const { data } = ctx.getImageData(0, 0, w, h);
  bitmap.close();

  const isPlain = (full && w === h) || (w === TILE_SIZE && h === TILE_SIZE);
  const out = new Float32Array(isPlain ? w * h : TILE_SIZE * TILE_SIZE);

  if (isPlain) {
    for (let i = 0, p = 0; i < out.length; i++, p += 4) {
      out[i] = decodeTerrarium(data[p], data[p + 1], data[p + 2]);
    }
    return out;
  }

  if (w === TILE_SIZE * 2 && h === TILE_SIZE * 2) {
    // 2x2 box average from 512px DEM to 256px for crisp, anti-aliased slopes
    for (let y = 0; y < TILE_SIZE; y++) {
      const sy0 = y * 2;
      const sy1 = sy0 + 1;
      const row0 = sy0 * w;
      const row1 = sy1 * w;
      const outRow = y * TILE_SIZE;
      for (let x = 0; x < TILE_SIZE; x++) {
        const sx0 = x * 2;
        const sx1 = sx0 + 1;
        const p00 = (row0 + sx0) * 4;
        const p10 = (row0 + sx1) * 4;
        const p01 = (row1 + sx0) * 4;
        const p11 = (row1 + sx1) * 4;
        const e00 = decodeTerrarium(data[p00], data[p00 + 1], data[p00 + 2]);
        const e10 = decodeTerrarium(data[p10], data[p10 + 1], data[p10 + 2]);
        const e01 = decodeTerrarium(data[p01], data[p01 + 1], data[p01 + 2]);
        const e11 = decodeTerrarium(data[p11], data[p11 + 1], data[p11 + 2]);
        out[outRow + x] = (e00 + e10 + e01 + e11) * 0.25;
      }
    }
    return out;
  }

  // Generic resample fallback
  for (let y = 0; y < TILE_SIZE; y++) {
    const sy = Math.min(h - 1, Math.floor((y / TILE_SIZE) * h));
    const outRow = y * TILE_SIZE;
    for (let x = 0; x < TILE_SIZE; x++) {
      const sx = Math.min(w - 1, Math.floor((x / TILE_SIZE) * w));
      const p = (sy * w + sx) * 4;
      out[outRow + x] = decodeTerrarium(data[p], data[p + 1], data[p + 2]);
    }
  }
  return out;
}

/** For places zoomed in further than the terrain saved on this device. */
async function demFromSavedParent(z: number, x: number, y: number, full: boolean): Promise<Float32Array | null> {
  const parent = await findSavedParentDem(z, x, y);
  if (!parent) return null;
  const { data, contentType } = parent.tile;
  const bitmap = await decodeBlobToBitmap(new Blob([data], { type: contentType }));
  const size = bitmap.width;
  if (size !== bitmap.height) return null;
  return elevationsFromParent(
    decodeBitmapToElevations(bitmap, true),
    size,
    parent.up,
    x,
    y,
    full ? size : TILE_SIZE
  );
}

async function fetchDemTile(
  z: number,
  x: number,
  y: number,
  reqId: number,
  full = false
): Promise<Float32Array> {
  if (cancelledIds.has(reqId)) throw new Error('Aborted');

  const key = `${z}/${x}/${y}${full ? '/full' : ''}`;
  const cached = demCache.get(key);
  if (cached) {
    cachePut(key, cached);
    return cached;
  }

  let entry = demInflight.get(key);
  if (!entry) {
    const controller = new AbortController();
    const waiters = new Set<number>();
    const promise = (async () => {
      const primaryUrl = fillTemplate(DEM_PRIMARY_TILES[0], z, x, y);
      const fallbackUrl = fillTemplate(DEM_FALLBACK_TILES[0], z, x, y);
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) {
          await abortableDelay(200, controller.signal);
        }
        try {
          const res = await fetchTileNetworkFirst(primaryUrl, {
            online: deviceOnline,
            signal: controller.signal,
            fallbackUrl,
            timeoutMs: 6500,
          });
          if (controller.signal.aborted) throw new Error('Aborted');
          const blob = new Blob([res.data], { type: res.contentType });
          const bitmap = await decodeBlobToBitmap(blob);
          const elev = decodeBitmapToElevations(bitmap, full);
          // At 1 MB each, only the browser's own cache keeps those
          if (!full) cachePut(key, elev);
          return elev;
        } catch (err) {
          if (err instanceof Error && err.message === 'OFFSCREEN_UNSUPPORTED') {
            throw err;
          }
          if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
            throw new Error('Aborted');
          }
          lastErr = err;
          if (!deviceOnline || (err instanceof Error && err.message.includes('HTTP 404'))) {
            break;
          }
        }
      }
      const coarser = await demFromSavedParent(z, x, y, full);
      if (coarser) {
        // Real detail replaces it as soon as there is a connection
        if (!full && !deviceOnline) cachePut(key, coarser);
        return coarser;
      }
      throw lastErr ?? new Error(`Failed to load DEM tile ${key}`);
    })().finally(() => {
      if (demInflight.get(key) === entry) {
        demInflight.delete(key);
      }
    });

    entry = { promise, controller, waiters };
    demInflight.set(key, entry);
  }

  entry.waiters.add(reqId);
  let reqKeys = reqToDemKeys.get(reqId);
  if (!reqKeys) {
    reqKeys = new Set<string>();
    reqToDemKeys.set(reqId, reqKeys);
  }
  reqKeys.add(key);

  try {
    return await entry.promise;
  } finally {
    entry.waiters.delete(reqId);
    reqToDemKeys.get(reqId)?.delete(key);
  }
}

function fetchDemTileWithSoftTimeout(
  z: number,
  x: number,
  y: number,
  reqId: number,
  timeoutMs: number
): Promise<Float32Array | null> {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        resolve(null);
      }
    }, timeoutMs);

    fetchDemTile(z, x, y, reqId).then(
      (elev) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve(elev);
        }
      },
      () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve(null);
        }
      }
    );
  });
}

async function buildPaddedElevationGrid(
  z: number,
  x: number,
  y: number,
  reqId: number
): Promise<Float32Array> {
  if (cancelledIds.has(reqId)) throw new Error('Aborted');
  const center = await fetchDemTile(z, x, y, reqId);
  if (cancelledIds.has(reqId)) throw new Error('Aborted');

  const padded = new Float32Array(PADDED_SIZE * PADDED_SIZE);
  const maxTile = (1 << z) - 1;

  // Copy center tile into [HALO..HALO+TILE_SIZE-1]
  for (let row = 0; row < TILE_SIZE; row++) {
    const srcOffset = row * TILE_SIZE;
    const dstOffset = (row + HALO) * PADDED_SIZE + HALO;
    padded.set(center.subarray(srcOffset, srcOffset + TILE_SIZE), dstOffset);
  }

  // Fetch only the 4 cardinal neighbors with a soft timeout so slow neighbors clamp cleanly
  const cardinalSpecs: Array<{ dx: number; dy: number }> = [
    { dx: 0, dy: -1 },
    { dx: -1, dy: 0 },
    { dx: 1, dy: 0 },
    { dx: 0, dy: 1 },
  ];

  const neighborResults = await Promise.all(
    cardinalSpecs.map(({ dx, dy }) => {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx > maxTile || ny > maxTile) {
        return Promise.resolve(null);
      }
      return fetchDemTileWithSoftTimeout(z, nx, ny, reqId, NEIGHBOR_TIMEOUT_MS);
    })
  );

  if (cancelledIds.has(reqId)) throw new Error('Aborted');

  for (let idx = 0; idx < cardinalSpecs.length; idx++) {
    const { dx, dy } = cardinalSpecs[idx];
    const neighbor = neighborResults[idx];

    const dstXStart = dx === -1 ? 0 : dx === 0 ? HALO : HALO + TILE_SIZE;
    const dstYStart = dy === -1 ? 0 : dy === 0 ? HALO : HALO + TILE_SIZE;
    const width = dx === 0 ? TILE_SIZE : HALO;
    const height = dy === 0 ? TILE_SIZE : HALO;

    if (neighbor) {
      const srcXStart = dx === -1 ? TILE_SIZE - HALO : 0;
      const srcYStart = dy === -1 ? TILE_SIZE - HALO : 0;
      for (let r = 0; r < height; r++) {
        const srcRow = (srcYStart + r) * TILE_SIZE + srcXStart;
        const dstRow = (dstYStart + r) * PADDED_SIZE + dstXStart;
        padded.set(neighbor.subarray(srcRow, srcRow + width), dstRow);
      }
    } else {
      // Clamp from center tile edges
      for (let r = 0; r < height; r++) {
        const clampY = dy === -1 ? 0 : dy === 1 ? TILE_SIZE - 1 : r;
        const dstRow = (dstYStart + r) * PADDED_SIZE + dstXStart;
        const centerRow = clampY * TILE_SIZE;
        for (let c = 0; c < width; c++) {
          const clampX = dx === -1 ? 0 : dx === 1 ? TILE_SIZE - 1 : c;
          padded[dstRow + c] = center[centerRow + clampX];
        }
      }
    }
  }

  // Clamp the 4 tiny HALO x HALO corner squares from center tile corners
  const corners: Array<{ dx: number; dy: number; val: number }> = [
    { dx: -1, dy: -1, val: center[0] },
    { dx: 1, dy: -1, val: center[TILE_SIZE - 1] },
    { dx: -1, dy: 1, val: center[(TILE_SIZE - 1) * TILE_SIZE] },
    { dx: 1, dy: 1, val: center[TILE_SIZE * TILE_SIZE - 1] },
  ];
  for (const { dx, dy, val } of corners) {
    const dstXStart = dx === -1 ? 0 : HALO + TILE_SIZE;
    const dstYStart = dy === -1 ? 0 : HALO + TILE_SIZE;
    for (let r = 0; r < HALO; r++) {
      const dstRow = (dstYStart + r) * PADDED_SIZE + dstXStart;
      padded.fill(val, dstRow, dstRow + HALO);
    }
  }

  return padded;
}

interface RawTileRenderResult {
  rgba: ArrayBuffer | null;
  width: number;
  height: number;
  minVal: number;
  maxVal: number;
  hasData: boolean;
}

function emptyRawTile(): RawTileRenderResult {
  return { rgba: null, width: TILE_SIZE, height: TILE_SIZE, minVal: 0, maxVal: 0, hasData: false };
}

/** A 512 px terrain tile is kept at full size here, the other layers use the 256 px average. */
async function renderSlope(z: number, x: number, y: number, reqId: number): Promise<RawTileRenderResult> {
  const elevations = await fetchDemTile(z, x, y, reqId, true);
  if (cancelledIds.has(reqId)) throw new Error('Aborted');
  const { rgba, size: width, min, max } = renderSlopeTile(elevations, Math.sqrt(elevations.length), z, y);
  return { rgba: rgba.buffer, width, height: width, minVal: min, maxVal: max, hasData: true };
}

async function renderSlabs(z: number, x: number, y: number, reqId: number): Promise<RawTileRenderResult> {
  if (cancelledIds.has(reqId)) throw new Error('Aborted');
  const mesh = slabsMeshForTile(slabsRegions, slabsPeriod, z, x, y);
  if (!mesh) return emptyRawTile();
  const padded = await buildPaddedElevationGrid(z, x, y, reqId);
  if (cancelledIds.has(reqId)) throw new Error('Aborted');
  const { rgba, width, height, minVal, maxVal, hasData } = drawSlabsTile(
    mesh, padded, z, x, y, snowlineMaskEnabled ? snowGrid : null
  );
  return { rgba: rgba?.buffer ?? null, width, height, minVal, maxVal, hasData };
}

interface RenderJob {
  id: number;
  mode: 'slope' | 'slabs';
  z: number;
  x: number;
  y: number;
}

const jobQueue: RenderJob[] = [];
const activeIds = new Set<number>();

interface WorkerScopeLike {
  onmessage: ((ev: MessageEvent<TerrainWorkerRequest>) => void) | null;
  postMessage: (message: TerrainWorkerResponse, transfer?: Transferable[]) => void;
}

const workerSelf = self as unknown as WorkerScopeLike;

function drainQueue(): void {
  while (activeIds.size < MAX_CONCURRENT_JOBS && jobQueue.length > 0) {
    // LIFO: prioritize the most recently requested viewport tiles during pan/zoom
    const job = jobQueue.pop()!;
    if (cancelledIds.delete(job.id)) {
      continue;
    }

    activeIds.add(job.id);
    const task =
      job.mode === 'slope'
        ? renderSlope(job.z, job.x, job.y, job.id)
        : renderSlabs(job.z, job.x, job.y, job.id);

    task.then(
      ({ rgba, width, height, minVal, maxVal, hasData }) => {
        activeIds.delete(job.id);
        detachReqFromDemFetches(job.id);
        const wasCancelled = cancelledIds.delete(job.id);
        if (!wasCancelled) {
          const transfer: Transferable[] = rgba ? [rgba] : [];
          workerSelf.postMessage(
            {
              type: 'tileResult',
              id: job.id,
              rgba,
              width,
              height,
              minVal,
              maxVal,
              hasData,
            },
            transfer
          );
        }
        drainQueue();
      },
      (err: unknown) => {
        activeIds.delete(job.id);
        detachReqFromDemFetches(job.id);
        const wasCancelled = cancelledIds.delete(job.id);
        if (!wasCancelled) {
          workerSelf.postMessage({
            type: 'tileError',
            id: job.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        drainQueue();
      }
    );
  }
}

workerSelf.onmessage = (event: MessageEvent<TerrainWorkerRequest>) => {
  const msg = event.data;

  if (msg.type === 'setOnlineStatus') {
    // Terrain made from coarser tiles must not outlive the outage
    if (msg.online && !deviceOnline) demCache.clear();
    deviceOnline = msg.online;
    return;
  }

  if (msg.type === 'setSlabsState') {
    slabsRegions = msg.regions;
    slabsPeriod = msg.period;
    snowlineMaskEnabled = msg.snowlineMaskEnabled;
    snowGrid = msg.snowGrid;
    return;
  }

  if (msg.type === 'cancelTile') {
    // Drop queued jobs immediately without starting DEM fetches or leaking cancelledIds
    const qIdx = jobQueue.findIndex((j) => j.id === msg.id);
    if (qIdx !== -1) {
      jobQueue.splice(qIdx, 1);
      return;
    }
    if (activeIds.has(msg.id)) {
      cancelledIds.add(msg.id);
      detachReqFromDemFetches(msg.id);
    }
    return;
  }

  if (msg.type === 'renderTile') {
    jobQueue.push({
      id: msg.id,
      mode: msg.mode,
      z: msg.z,
      x: msg.x,
      y: msg.y,
    });
    drainQueue();
  }
};
