import { DEM_FALLBACK_TILES, DEM_PRIMARY_TILES } from '../config/alps';
import { slabsExposureToRgba, slopeAngleToRgba } from '../config/scales';
import { decodeTerrarium, metersPerPixelAtLat, tileYToLat } from '../data/dem';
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

const demCache = new Map<string, Float32Array>();
const demInflight = new Map<string, Promise<Float32Array>>();
const cancelledIds = new Set<number>();

let slabsRegions: SlabsRegionSummary[] = [];
let slabsPeriod: 'am' | 'pm' = 'am';
let snowlineMaskEnabled = false;
let snowGrid: WorkerSnowGrid | null = null;
let deviceOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;

// Single persistent OffscreenCanvas prevents iOS Safari canvas backing-store exhaustion
let decodeCanvas: OffscreenCanvas | null = null;
let decodeCtx: OffscreenCanvasRenderingContext2D | null = null;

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

function decodeBitmapTo256Elevations(bitmap: ImageBitmap): Float32Array {
  const w = bitmap.width;
  const h = bitmap.height;
  if (typeof OffscreenCanvas === 'undefined') {
    bitmap.close();
    throw new Error('OFFSCREEN_UNSUPPORTED');
  }
  if (!decodeCanvas) {
    decodeCanvas = new OffscreenCanvas(w, h);
    decodeCtx = decodeCanvas.getContext('2d', { willReadFrequently: true });
  } else if (decodeCanvas.width !== w || decodeCanvas.height !== h) {
    decodeCanvas.width = w;
    decodeCanvas.height = h;
    decodeCtx = decodeCanvas.getContext('2d', { willReadFrequently: true });
  }
  if (!decodeCtx) {
    bitmap.close();
    throw new Error('OFFSCREEN_UNSUPPORTED');
  }

  decodeCtx.clearRect(0, 0, w, h);
  decodeCtx.drawImage(bitmap, 0, 0);
  const { data } = decodeCtx.getImageData(0, 0, w, h);
  bitmap.close();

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

async function fetchDemTile(z: number, x: number, y: number): Promise<Float32Array> {
  const key = `${z}/${x}/${y}`;
  const cached = demCache.get(key);
  if (cached) {
    cachePut(key, cached);
    return cached;
  }

  const inflight = demInflight.get(key);
  if (inflight) return inflight;

  const promise = (async () => {
    const primaryUrl = fillTemplate(DEM_PRIMARY_TILES[0], z, x, y);
    const fallbackUrl = fillTemplate(DEM_FALLBACK_TILES[0], z, x, y);
    const res = await fetchTileNetworkFirst(primaryUrl, {
      online: deviceOnline,
      fallbackUrl,
      timeoutMs: 6500,
    });
    const blob = new Blob([res.data], { type: res.contentType });
    const bitmap = await decodeBlobToBitmap(blob);
    const elev = decodeBitmapTo256Elevations(bitmap);
    cachePut(key, elev);
    return elev;
  })().finally(() => {
    demInflight.delete(key);
  });

  demInflight.set(key, promise);
  return promise;
}

async function buildPaddedElevationGrid(
  z: number,
  x: number,
  y: number,
  reqId: number
): Promise<Float32Array> {
  if (cancelledIds.has(reqId)) throw new Error('Aborted');
  const center = await fetchDemTile(z, x, y);
  if (cancelledIds.has(reqId)) throw new Error('Aborted');

  const padded = new Float32Array(PADDED_SIZE * PADDED_SIZE);
  const maxTile = (1 << z) - 1;

  // Copy center tile into [HALO..HALO+TILE_SIZE-1]
  for (let row = 0; row < TILE_SIZE; row++) {
    const srcOffset = row * TILE_SIZE;
    const dstOffset = (row + HALO) * PADDED_SIZE + HALO;
    padded.set(center.subarray(srcOffset, srcOffset + TILE_SIZE), dstOffset);
  }

  // Fetch only the 4 cardinal neighbors (cuts HTTP requests nearly in half; clamp 4 tiny corners)
  const cardinalSpecs: Array<{ dx: number; dy: number }> = [
    { dx: 0, dy: -1 },
    { dx: -1, dy: 0 },
    { dx: 1, dy: 0 },
    { dx: 0, dy: 1 },
  ];

  const neighborResults = await Promise.allSettled(
    cardinalSpecs.map(({ dx, dy }) => {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx > maxTile || ny > maxTile) {
        return Promise.reject(new Error('Out of bounds'));
      }
      return fetchDemTile(z, nx, ny);
    })
  );

  if (cancelledIds.has(reqId)) throw new Error('Aborted');

  for (let idx = 0; idx < cardinalSpecs.length; idx++) {
    const { dx, dy } = cardinalSpecs[idx];
    const settled = neighborResults[idx];
    const neighbor = settled.status === 'fulfilled' ? settled.value : null;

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

async function renderSlopeTile(
  z: number,
  x: number,
  y: number,
  reqId: number
): Promise<RawTileRenderResult> {
  const padded = await buildPaddedElevationGrid(z, x, y, reqId);
  if (cancelledIds.has(reqId)) throw new Error('Aborted');
  const centerLat = tileYToLat(y + 0.5, z);
  const mpp = metersPerPixelAtLat(centerLat, z, TILE_SIZE);
  const denom = 8 * mpp;
  const radToDeg = 180 / Math.PI;

  const rgba = new Uint8ClampedArray(TILE_SIZE * TILE_SIZE * 4);
  let minVal = Infinity;
  let maxVal = -Infinity;
  let hasVisible = false;

  for (let py = 0; py < TILE_SIZE; py++) {
    const gy = py + HALO;
    const rowUp = (gy - 1) * PADDED_SIZE;
    const rowMid = gy * PADDED_SIZE;
    const rowDown = (gy + 1) * PADDED_SIZE;
    const outRow = py * TILE_SIZE;

    for (let px = 0; px < TILE_SIZE; px++) {
      const gx = px + HALO;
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

  const rgba = new Uint8ClampedArray(TILE_SIZE * TILE_SIZE * 4);
  let minVal = Infinity;
  let maxVal = -Infinity;
  let hasData = false;

  for (let py = 0; py < TILE_SIZE; py++) {
    const gy = py + HALO;
    const cy0 = py >> 4; // Math.floor(py / 16)
    const ty = (py & 15) / COARSE_STEP;
    const lat = south + (north - south) * (1 - (py + 0.5) / TILE_SIZE);
    const outRow = py * TILE_SIZE;
    const gyRow = gy * PADDED_SIZE;

    for (let px = 0; px < TILE_SIZE; px++) {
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

  return {
    rgba: hasData ? rgba.buffer : null,
    width: TILE_SIZE,
    height: TILE_SIZE,
    minVal: hasData ? minVal : 0,
    maxVal: hasData ? maxVal : 0,
    hasData,
  };
}

interface WorkerScopeLike {
  onmessage: ((ev: MessageEvent<TerrainWorkerRequest>) => void) | null;
  postMessage: (message: TerrainWorkerResponse, transfer?: Transferable[]) => void;
}

const workerSelf = self as unknown as WorkerScopeLike;

workerSelf.onmessage = (event: MessageEvent<TerrainWorkerRequest>) => {
  const msg = event.data;

  if (msg.type === 'setOnlineStatus') {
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
    cancelledIds.add(msg.id);
    return;
  }

  if (msg.type === 'renderTile') {
    const task =
      msg.mode === 'slope'
        ? renderSlopeTile(msg.z, msg.x, msg.y, msg.id)
        : renderSlabsTile(msg.z, msg.x, msg.y, msg.id);

    task.then(
      ({ rgba, width, height, minVal, maxVal, hasData }) => {
        cancelledIds.delete(msg.id);
        const transfer: Transferable[] = rgba ? [rgba] : [];
        workerSelf.postMessage(
          {
            type: 'tileResult',
            id: msg.id,
            rgba,
            width,
            height,
            minVal,
            maxVal,
            hasData,
          },
          transfer
        );
      },
      (err: unknown) => {
        cancelledIds.delete(msg.id);
        workerSelf.postMessage({
          type: 'tileError',
          id: msg.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    );
  }
};
