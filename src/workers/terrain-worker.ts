import { DEM_FALLBACK_TILES, DEM_PRIMARY_TILES } from '../config/alps';
import { slabsExposureToRgba, slopeAngleToRgba } from '../config/scales';
import {
  decodeTerrarium,
  elevationsFromParent,
  findSavedParentDem,
  metersPerPixelAtLat,
  tileYToLat,
} from '../data/dem';
import { fetchTileNetworkFirst } from '../data/offline-store';
import {
  aspectDegToSector,
  blendRegionsAtPoint,
  computeDce,
  computeSlabs1LR,
  computeSnowlineMask,
  type BlendedSlabsInputs,
} from '../data/slabs';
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

const TILE_SIZE = 256;
const HALO = 10;
const PADDED_SIZE = TILE_SIZE + HALO * 2;
const MAX_DEM_CACHE = 96;
const COARSE_STEP = 16;
const COARSE_GRID = TILE_SIZE / COARSE_STEP + 1; // 17x17
const BORDER_MARGIN_DEG = 0.03;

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

function tileXToLng(x: number, z: number): number {
  return (x / Math.pow(2, z)) * 360 - 180;
}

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

function readBitmap(bitmap: ImageBitmap): { data: Uint8ClampedArray; w: number; h: number } {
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
  return { data, w, h };
}

function decodeBitmapTo256Elevations(bitmap: ImageBitmap): Float32Array {
  const { data, w, h } = readBitmap(bitmap);
  const out = new Float32Array(TILE_SIZE * TILE_SIZE);

  if (w === TILE_SIZE && h === TILE_SIZE) {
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

async function demFromSavedParent(z: number, x: number, y: number): Promise<Float32Array | null> {
  const parent = await findSavedParentDem(z, x, y);
  if (!parent) return null;
  const { data: bytes, contentType } = parent.tile;
  const { data, w } = readBitmap(await decodeBlobToBitmap(new Blob([bytes], { type: contentType })));
  const elevations = new Float32Array(w * w);
  for (let i = 0, p = 0; i < elevations.length; i++, p += 4) {
    elevations[i] = decodeTerrarium(data[p], data[p + 1], data[p + 2]);
  }
  return elevationsFromParent(elevations, w, parent.up, x, y, TILE_SIZE);
}

async function fetchDemTile(
  z: number,
  x: number,
  y: number,
  reqId: number
): Promise<Float32Array> {
  if (cancelledIds.has(reqId)) throw new Error('Aborted');

  const key = `${z}/${x}/${y}`;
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
          const elev = decodeBitmapTo256Elevations(bitmap);
          cachePut(key, elev);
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
      const coarser = await demFromSavedParent(z, x, y);
      if (coarser) {
        // Real detail replaces it as soon as there is a connection
        if (!deviceOnline) cachePut(key, coarser);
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

/**
 * Renders a 256×256 slope tile using ONLY the center DEM tile (5× fewer HTTP fetches
 * during pan/zoom). Copies 1 px border strips from any cardinal neighbor already in
 * `demCache` for seamless edges and clamps otherwise.
 */
async function renderSlopeTile(
  z: number,
  x: number,
  y: number,
  reqId: number
): Promise<RawTileRenderResult> {
  const center = await fetchDemTile(z, x, y, reqId);
  if (cancelledIds.has(reqId)) throw new Error('Aborted');

  const S = TILE_SIZE + 2; // 258×258 (1 px halo)
  const grid = new Float32Array(S * S);

  for (let row = 0; row < TILE_SIZE; row++) {
    grid.set(center.subarray(row * TILE_SIZE, (row + 1) * TILE_SIZE), (row + 1) * S + 1);
  }

  const maxTile = (1 << z) - 1;
  const topNeighbor = y > 0 ? demCache.get(`${z}/${x}/${y - 1}`) : undefined;
  const bottomNeighbor = y < maxTile ? demCache.get(`${z}/${x}/${y + 1}`) : undefined;
  const leftNeighbor = x > 0 ? demCache.get(`${z}/${x - 1}/${y}`) : undefined;
  const rightNeighbor = x < maxTile ? demCache.get(`${z}/${x + 1}/${y}`) : undefined;

  if (topNeighbor) {
    grid.set(topNeighbor.subarray((TILE_SIZE - 1) * TILE_SIZE, TILE_SIZE * TILE_SIZE), 1);
  } else {
    grid.set(center.subarray(0, TILE_SIZE), 1);
  }

  const lastRowOffset = (TILE_SIZE + 1) * S + 1;
  if (bottomNeighbor) {
    grid.set(bottomNeighbor.subarray(0, TILE_SIZE), lastRowOffset);
  } else {
    grid.set(center.subarray((TILE_SIZE - 1) * TILE_SIZE, TILE_SIZE * TILE_SIZE), lastRowOffset);
  }

  for (let r = 0; r < TILE_SIZE; r++) {
    const rowOff = (r + 1) * S;
    grid[rowOff] = leftNeighbor ? leftNeighbor[r * TILE_SIZE + (TILE_SIZE - 1)] : center[r * TILE_SIZE];
    grid[rowOff + TILE_SIZE + 1] = rightNeighbor
      ? rightNeighbor[r * TILE_SIZE]
      : center[r * TILE_SIZE + (TILE_SIZE - 1)];
  }

  grid[0] = center[0];
  grid[TILE_SIZE + 1] = center[TILE_SIZE - 1];
  grid[(TILE_SIZE + 1) * S] = center[(TILE_SIZE - 1) * TILE_SIZE];
  grid[(TILE_SIZE + 1) * S + TILE_SIZE + 1] = center[TILE_SIZE * TILE_SIZE - 1];

  const centerLat = tileYToLat(y + 0.5, z);
  const mpp = metersPerPixelAtLat(centerLat, z, TILE_SIZE);
  const denom = 8 * mpp;
  const radToDeg = 180 / Math.PI;

  const rgba = new Uint8ClampedArray(TILE_SIZE * TILE_SIZE * 4);
  let minVal = Infinity;
  let maxVal = -Infinity;
  let hasVisible = false;

  for (let py = 0; py < TILE_SIZE; py++) {
    const gy = py + 1;
    const rowUp = (gy - 1) * S;
    const rowMid = gy * S;
    const rowDown = (gy + 1) * S;
    const outRow = py * TILE_SIZE;

    for (let px = 0; px < TILE_SIZE; px++) {
      const gx = px + 1;
      const a = grid[rowUp + gx - 1];
      const b = grid[rowUp + gx];
      const c = grid[rowUp + gx + 1];
      const d = grid[rowMid + gx - 1];
      const f = grid[rowMid + gx + 1];
      const g = grid[rowDown + gx - 1];
      const h = grid[rowDown + gx];
      const i = grid[rowDown + gx + 1];

      const dzdx = (c + 2 * f + i - (a + 2 * d + g)) / denom;
      const dzdy = (g + 2 * h + i - (a + 2 * b + c)) / denom;
      const slopeDeg = Math.atan(Math.sqrt(dzdx * dzdx + dzdy * dzdy)) * radToDeg;

      if (slopeDeg < minVal) minVal = slopeDeg;
      if (slopeDeg > maxVal) maxVal = slopeDeg;

      const [r, gr, bl, al] = slopeAngleToRgba(slopeDeg);
      if (al > 0) {
        const p = (outRow + px) * 4;
        rgba[p] = r;
        rgba[p + 1] = gr;
        rgba[p + 2] = bl;
        rgba[p + 3] = al;
        hasVisible = true;
      }
    }
  }

  return {
    rgba: hasVisible ? rgba.buffer : null,
    width: TILE_SIZE,
    height: TILE_SIZE,
    minVal: Number.isFinite(minVal) ? minVal : 0,
    maxVal: Number.isFinite(maxVal) ? maxVal : 0,
    hasData: Number.isFinite(minVal),
  };
}

function sampleSnowGrid(grid: WorkerSnowGrid | null, lng: number, lat: number): number | null {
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

async function renderSlabsTile(
  z: number,
  x: number,
  y: number,
  reqId: number
): Promise<RawTileRenderResult> {
  if (cancelledIds.has(reqId)) throw new Error('Aborted');
  if (slabsRegions.length === 0) {
    return emptyRawTile();
  }

  const west = tileXToLng(x, z);
  const east = tileXToLng(x + 1, z);
  const north = tileYToLat(y, z);
  const south = tileYToLat(y + 1, z);

  const matchingRegions = slabsRegions.filter((r) => {
    const [rw, rs, re, rn] = r.bbox;
    return (
      rw - BORDER_MARGIN_DEG <= east &&
      re + BORDER_MARGIN_DEG >= west &&
      rs - BORDER_MARGIN_DEG <= north &&
      rn + BORDER_MARGIN_DEG >= south
    );
  });

  if (matchingRegions.length === 0) {
    return emptyRawTile();
  }

  // Evaluate blended bulletin inputs on a 17x17 coarse grid covering the tile
  const coarse: Array<BlendedSlabsInputs | null> = new Array(COARSE_GRID * COARSE_GRID);
  let anyCoarseHit = false;
  for (let cy = 0; cy < COARSE_GRID; cy++) {
    const lat = tileYToLat(y + (cy * COARSE_STEP) / TILE_SIZE, z);
    for (let cx = 0; cx < COARSE_GRID; cx++) {
      const lng = tileXToLng(x + (cx * COARSE_STEP) / TILE_SIZE, z);
      const b = blendRegionsAtPoint(matchingRegions, lng, lat, slabsPeriod);
      coarse[cy * COARSE_GRID + cx] = b;
      if (b) anyCoarseHit = true;
    }
  }

  if (!anyCoarseHit) {
    return emptyRawTile();
  }

  const padded = await buildPaddedElevationGrid(z, x, y, reqId);
  if (cancelledIds.has(reqId)) throw new Error('Aborted');

  const centerLat = tileYToLat(y + 0.5, z);
  const mpp = metersPerPixelAtLat(centerLat, z, TILE_SIZE);
  const denom = 8 * mpp;
  const radToDeg = 180 / Math.PI;

  // Compute slope bins (0..90°), aspect, and aspect sector over padded interior
  const slopeBins = new Uint8Array(PADDED_SIZE * PADDED_SIZE);
  const aspects = new Float32Array(PADDED_SIZE * PADDED_SIZE);
  const sectors = new Uint8Array(PADDED_SIZE * PADDED_SIZE);

  for (let gy = 1; gy < PADDED_SIZE - 1; gy++) {
    const rowUp = (gy - 1) * PADDED_SIZE;
    const rowMid = gy * PADDED_SIZE;
    const rowDown = (gy + 1) * PADDED_SIZE;

    for (let gx = 1; gx < PADDED_SIZE - 1; gx++) {
      const a = padded[rowUp + gx - 1];
      const b = padded[rowUp + gx];
      const c = padded[rowUp + gx + 1];
      const d = padded[rowMid + gx - 1];
      const f = padded[rowMid + gx + 1];
      const g = padded[rowDown + gx - 1];
      const h = padded[rowDown + gx];
      const i = padded[rowDown + gx + 1];

      const dzdx = (c + 2 * f + i - (a + 2 * d + g)) / denom;
      const dzdy = (g + 2 * h + i - (a + 2 * b + c)) / denom;
      const slopeDeg = Math.atan(Math.sqrt(dzdx * dzdx + dzdy * dzdy)) * radToDeg;

      let aspectDeg = 0;
      if (Math.abs(dzdx) > 1e-6 || Math.abs(dzdy) > 1e-6) {
        aspectDeg = Math.atan2(-dzdx, dzdy) * radToDeg;
        if (aspectDeg < 0) aspectDeg += 360;
      }

      const idx = rowMid + gx;
      slopeBins[idx] = Math.min(90, Math.round(slopeDeg));
      aspects[idx] = aspectDeg;
      sectors[idx] = aspectDegToSector(aspectDeg);
    }
  }

  // Circular ~40 m kernel offsets
  const radiusPx = Math.max(1, Math.min(HALO - 1, Math.round(40 / mpp)));
  const offsetList: number[] = [];
  for (let dy = -radiusPx; dy <= radiusPx; dy++) {
    for (let dx = -radiusPx; dx <= radiusPx; dx++) {
      if (dx * dx + dy * dy <= radiusPx * radiusPx) {
        offsetList.push(dy * PADDED_SIZE + dx);
      }
    }
  }
  const kernelOffsets = Int32Array.from(offsetList);
  const kernelLen = kernelOffsets.length;
  const idx85 = Math.min(kernelLen - 1, Math.floor(0.85 * (kernelLen - 1)));
  const topCountNeeded = kernelLen - idx85;
  const hist = new Uint16Array(91);
  const interpWeights = new Float32Array(8);

  const stride = z >= 13 ? 2 : 1;
  const outSize = TILE_SIZE / stride; // 128 at z>=13, 256 at z<=12
  const rgba = new Uint8ClampedArray(outSize * outSize * 4);
  let minVal = Infinity;
  let maxVal = -Infinity;
  let hasData = false;

  for (let oy = 0; oy < outSize; oy++) {
    const py = oy * stride;
    const gy = py + HALO;
    const cy0 = py >> 4; // Math.floor(py / 16)
    const ty = (py & 15) / COARSE_STEP;
    const lat = south + (north - south) * (1 - (py + 0.5) / TILE_SIZE);
    const outRow = oy * outSize;
    const gyRow = gy * PADDED_SIZE;

    for (let ox = 0; ox < outSize; ox++) {
      const px = ox * stride;
      const cx0 = px >> 4;
      const tx = (px & 15) / COARSE_STEP;

      const c00 = coarse[cy0 * COARSE_GRID + cx0];
      const c10 = coarse[cy0 * COARSE_GRID + cx0 + 1];
      const c01 = coarse[(cy0 + 1) * COARSE_GRID + cx0];
      const c11 = coarse[(cy0 + 1) * COARSE_GRID + cx0 + 1];

      if (!c00 && !c10 && !c01 && !c11) continue;

      // Bilinearly interpolate available corners
      const w00 = c00 ? (1 - tx) * (1 - ty) : 0;
      const w10 = c10 ? tx * (1 - ty) : 0;
      const w01 = c01 ? (1 - tx) * ty : 0;
      const w11 = c11 ? tx * ty : 0;
      const wSum = w00 + w10 + w01 + w11;
      if (wSum <= 1e-5) continue;

      const dl =
        ((c00 ? c00.dangerLevel * w00 : 0) +
          (c10 ? c10.dangerLevel * w10 : 0) +
          (c01 ? c01.dangerLevel * w01 : 0) +
          (c11 ? c11.dangerLevel * w11 : 0)) /
        wSum;

      // O(k) 1°-bucket histogram for ~40 m 85th-percentile slope (MSA40) with early reject
      const gx = px + HALO;
      const centerIdx = gyRow + gx;
      const minDisplayBin = dl >= 5 ? 22 : 26;
      let maxBin = 0;

      for (let k = 0; k < kernelLen; k++) {
        const bin = slopeBins[centerIdx + kernelOffsets[k]];
        hist[bin]++;
        if (bin > maxBin) maxBin = bin;
      }

      if (maxBin < minDisplayBin) {
        hist.fill(0, 0, maxBin + 1);
        continue;
      }

      let acc = 0;
      let msa40Deg = 0;
      for (let b = maxBin; b >= 0; b--) {
        acc += hist[b];
        if (acc >= topCountNeeded) {
          msa40Deg = b;
          break;
        }
      }
      hist.fill(0, 0, maxBin + 1);

      if (msa40Deg < minDisplayBin) continue;

      // Only compute elevation/aspect interpolation for pixels above the display threshold
      let ceSum = 0;
      let ceWSum = 0;
      if (c00 && c00.criticalElevationM !== null) {
        ceSum += c00.criticalElevationM * w00;
        ceWSum += w00;
      }
      if (c10 && c10.criticalElevationM !== null) {
        ceSum += c10.criticalElevationM * w10;
        ceWSum += w10;
      }
      if (c01 && c01.criticalElevationM !== null) {
        ceSum += c01.criticalElevationM * w01;
        ceWSum += w01;
      }
      if (c11 && c11.criticalElevationM !== null) {
        ceSum += c11.criticalElevationM * w11;
        ceWSum += w11;
      }

      const criticalElevationM = ceWSum > 0 ? ceSum / ceWSum : null;
      const nearest = c00 ?? c10 ?? c01 ?? c11!;
      const elevationDirection =
        criticalElevationM !== null ? nearest.elevationDirection : 'all';

      for (let s = 0; s < 8; s++) {
        interpWeights[s] =
          ((c00 ? c00.aspectWeights[s] * w00 : 0) +
            (c10 ? c10.aspectWeights[s] * w10 : 0) +
            (c01 ? c01.aspectWeights[s] * w01 : 0) +
            (c11 ? c11.aspectWeights[s] * w11 : 0)) /
          wSum;
      }

      let steepCount = 0;
      let steepAspectSum = 0;
      for (let k = 0; k < kernelLen; k++) {
        const nIdx = centerIdx + kernelOffsets[k];
        if (slopeBins[nIdx] > 25) {
          steepCount++;
          steepAspectSum += interpWeights[sectors[nIdx]];
        }
      }

      const aof =
        steepCount > 0 ? steepAspectSum / steepCount : interpWeights[sectors[centerIdx]];
      const elevationM = padded[centerIdx];
      const dceM = computeDce(elevationM, criticalElevationM, elevationDirection);

      const slabs = computeSlabs1LR({
        msa40Deg,
        elevationM,
        dangerLevel: dl,
        dceM,
        aof,
      });

      let maskFactor = 1;
      if (snowlineMaskEnabled && snowGrid) {
        const lng = west + (east - west) * ((px + 0.5) / TILE_SIZE);
        const snowDepthCm = sampleSnowGrid(snowGrid, lng, lat);
        maskFactor = computeSnowlineMask(snowDepthCm, aspects[centerIdx], true);
      }

      const [r, g, b, a] = slabsExposureToRgba(
        slabs.exposureScore,
        msa40Deg,
        dl,
        true,
        maskFactor
      );

      if (a > 0) {
        const p = (outRow + ox) * 4;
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

  return {
    rgba: hasData ? rgba.buffer : null,
    width: outSize,
    height: outSize,
    minVal: hasData ? minVal : 0,
    maxVal: hasData ? maxVal : 0,
    hasData,
  };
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
        ? renderSlopeTile(job.z, job.x, job.y, job.id)
        : renderSlabsTile(job.z, job.x, job.y, job.id);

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
