import { slabsExposureToRgba } from '../config/scales';
import type { SlabsRegionSummary, WorkerSnowGrid } from '../types';
import { metersPerPixelAtLat, tileYToLat } from './dem';
import {
  aspectDegToSector,
  blendRegionsAtPoint,
  computeDce,
  computeSlabs1LR,
  computeSnowlineMask,
  type BlendedSlabsInputs,
} from './slabs';
import { steepestGain } from './slope-field';

export const SLABS_TILE_SIZE = 256;
/** Terrain pixels needed around a tile. */
export const SLABS_HALO = 10;
const TILE_SIZE = SLABS_TILE_SIZE;
const HALO = SLABS_HALO;
const PADDED_SIZE = TILE_SIZE + HALO * 2;
const BORDER_MARGIN_DEG = 0.03;

export interface SlabsTile {
  rgba: Uint8ClampedArray<ArrayBuffer> | null;
  width: number;
  height: number;
  minVal: number;
  maxVal: number;
  hasData: boolean;
  /** Drawn exposure score per pixel, 0 where nothing is drawn. */
  scores: Float32Array;
}

/** Bulletin values on a coarse mesh over the tile. */
export interface SlabsMesh {
  /** Pixels between two mesh points. */
  step: number;
  /** Mesh points per edge. */
  pts: number;
  points: Array<BlendedSlabsInputs | null>;
}

/**
 * Two regions blend over about 3 km at their border. Mesh points at most about 1 km apart follow
 * that at every zoom, so the border does not get wider when the map zooms out.
 */
const meshStep = (z: number) => Math.max(2, Math.min(16, 2 ** (z - 7)));

function tileXToLng(x: number, z: number): number {
  return (x / Math.pow(2, z)) * 360 - 180;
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

/** Terrain of a tile at 256 px. Beyond its edges the outermost pixels continue. */
export function padElevations({ size, elevations }: { size: number; elevations: Float32Array }): Float32Array {
  const step = size / TILE_SIZE;
  const mean = new Float32Array(TILE_SIZE * TILE_SIZE);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      mean[Math.floor(y / step) * TILE_SIZE + Math.floor(x / step)] += elevations[y * size + x] / (step * step);
    }
  }
  const inTile = (v: number) => Math.max(0, Math.min(TILE_SIZE - 1, v - HALO));
  return Float32Array.from(
    { length: PADDED_SIZE * PADDED_SIZE },
    (_, i) => mean[inTile(Math.floor(i / PADDED_SIZE)) * TILE_SIZE + inTile(i % PADDED_SIZE)]
  );
}

/** The bulletin at a tile, or null where there is none. */
export function slabsMeshForTile(
  regions: SlabsRegionSummary[],
  period: 'am' | 'pm',
  z: number,
  x: number,
  y: number
): SlabsMesh | null {
  const west = tileXToLng(x, z);
  const east = tileXToLng(x + 1, z);
  const north = tileYToLat(y, z);
  const south = tileYToLat(y + 1, z);

  const matchingRegions = regions.filter((r) => {
    const [rw, rs, re, rn] = r.bbox;
    return (
      rw - BORDER_MARGIN_DEG <= east &&
      re + BORDER_MARGIN_DEG >= west &&
      rs - BORDER_MARGIN_DEG <= north &&
      rn + BORDER_MARGIN_DEG >= south
    );
  });

  if (matchingRegions.length === 0) {
    return null;
  }

  const step = meshStep(z);
  const pts = TILE_SIZE / step + 1;
  const points: SlabsMesh['points'] = new Array(pts * pts);
  let anyCoarseHit = false;
  for (let cy = 0; cy < pts; cy++) {
    const lat = tileYToLat(y + (cy * step) / TILE_SIZE, z);
    for (let cx = 0; cx < pts; cx++) {
      const lng = tileXToLng(x + (cx * step) / TILE_SIZE, z);
      const b = blendRegionsAtPoint(matchingRegions, lng, lat, period);
      points[cy * pts + cx] = b;
      if (b) anyCoarseHit = true;
    }
  }

  if (!anyCoarseHit) {
    return null;
  }
  return { step, pts, points };
}

/** Draws a tile from the bulletin and its terrain, which reaches SLABS_HALO pixels beyond the tile. */
export function drawSlabsTile(
  mesh: SlabsMesh,
  padded: Float32Array,
  z: number,
  x: number,
  y: number,
  snowGrid: WorkerSnowGrid | null
): SlabsTile {
  const { step, pts, points: coarse } = mesh;
  const west = tileXToLng(x, z);
  const east = tileXToLng(x + 1, z);
  const north = tileYToLat(y, z);
  const south = tileYToLat(y + 1, z);
  const centerLat = tileYToLat(y + 0.5, z);
  const mpp = metersPerPixelAtLat(centerLat, z, TILE_SIZE);
  // Coarse terrain is too smooth, see `steepestGain`
  const denom = (8 * mpp) / steepestGain(mpp);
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

  const outSize = TILE_SIZE;
  const rgba = new Uint8ClampedArray(outSize * outSize * 4);
  const scores = new Float32Array(outSize * outSize);
  let minVal = Infinity;
  let maxVal = -Infinity;
  let hasData = false;

  for (let oy = 0; oy < outSize; oy++) {
    const py = oy;
    const gy = py + HALO;
    const cy0 = Math.floor(py / step);
    const ty = (py % step) / step;
    const lat = south + (north - south) * (1 - (py + 0.5) / TILE_SIZE);
    const outRow = oy * outSize;
    const gyRow = gy * PADDED_SIZE;

    for (let ox = 0; ox < outSize; ox++) {
      const px = ox;
      const cx0 = Math.floor(px / step);
      const tx = (px % step) / step;

      const c00 = coarse[cy0 * pts + cx0];
      const c10 = coarse[cy0 * pts + cx0 + 1];
      const c01 = coarse[(cy0 + 1) * pts + cx0];
      const c11 = coarse[(cy0 + 1) * pts + cx0 + 1];

      if (!c00 && !c10 && !c01 && !c11) continue;

      // Bilinearly interpolate available corners
      const w00 = c00 ? (1 - tx) * (1 - ty) : 0;
      const w10 = c10 ? tx * (1 - ty) : 0;
      const w01 = c01 ? (1 - tx) * ty : 0;
      const w11 = c11 ? tx * ty : 0;
      const wSum = w00 + w10 + w01 + w11;
      // The bulletin ends half way between a mesh point with and one without it
      if (wSum < 0.5) continue;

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
      if (snowGrid) {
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
        scores[outRow + ox] = slabs.exposureScore;

        if (slabs.exposureScore < minVal) minVal = slabs.exposureScore;
        if (slabs.exposureScore > maxVal) maxVal = slabs.exposureScore;
        hasData = true;
      }
    }
  }

  return {
    rgba: hasData ? rgba : null,
    width: outSize,
    height: outSize,
    minVal: hasData ? minVal : 0,
    maxVal: hasData ? maxVal : 0,
    hasData,
    scores,
  };
}
