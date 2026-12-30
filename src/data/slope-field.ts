import { slopeAngleToRgba } from '../config/scales';
import { metersPerPixelAtLat, tileYToLat } from './dem';

/**
 * Finest terrain zoom of the slope and the avalanche layer, about 7 m per pixel. Closer views
 * enlarge it, so that a slope angle does not change any more there.
 */
export const SLOPE_MAX_ZOOM = 13;
const OUT_SIZE = 256;

/**
 * Coarse terrain is smoother, so it shows gentler slopes than the same mountain has in detail.
 * These factors for the tangent of the slope make up for it. They were measured on terrain tiles at
 * Zugspitze, Innsbruck, Kitzsteinhorn, Matterhorn and in the Dolomites. Between these places they
 * differ by about 0.03 up to 50 m per pixel and by up to 0.1 above. Each entry doubles the pixel size.
 */
const FINEST_M = 6.7;
const SLOPE_GAIN = [1, 1.025, 1.06, 1.14, 1.25, 1.43];
/** For the steepest part within 40 m, compared with pixels of 13 m. */
const STEEPEST_GAIN = [1, 1, 1.05, 1.21, 1.28, 1.4, 1.65];

function gainAt(table: number[], metersPerPixel: number): number {
  const at = Math.max(0, Math.min(table.length - 1, Math.log2(metersPerPixel / FINEST_M)));
  const i = Math.min(table.length - 2, Math.floor(at));
  return table[i] + (table[i + 1] - table[i]) * (at - i);
}

export const slopeGain = (metersPerPixel: number): number => gainAt(SLOPE_GAIN, metersPerPixel);
export const steepestGain = (metersPerPixel: number): number => gainAt(STEEPEST_GAIN, metersPerPixel);

const toDeg = (tangent: number) => (Math.atan(tangent) * 180) / Math.PI;

/**
 * Tangent of the slope at every pixel of a terrain tile. At the edges the terrain continues in a
 * straight line, so a tile looks the same whether or not its neighbours are loaded.
 */
export function slopeTangents(elevations: Float32Array, size: number, metersPerPixel: number): Float32Array {
  const width = size + 2;
  const grid = new Float32Array(width * width);
  for (let y = 0; y < size; y++) grid.set(elevations.subarray(y * size, (y + 1) * size), (y + 1) * width + 1);
  for (let y = 1; y <= size; y++) {
    const row = y * width;
    grid[row] = 2 * grid[row + 1] - grid[row + 2];
    grid[row + size + 1] = 2 * grid[row + size] - grid[row + size - 1];
  }
  for (let x = 0; x < width; x++) {
    grid[x] = 2 * grid[width + x] - grid[2 * width + x];
    grid[(size + 1) * width + x] = 2 * grid[size * width + x] - grid[(size - 1) * width + x];
  }
  const out = new Float32Array(size * size);
  const denom = 8 * metersPerPixel;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const up = y * width + x + 1;
      const mid = up + width;
      const down = mid + width;
      const east = grid[up + 1] + 2 * grid[mid + 1] + grid[down + 1] - grid[up - 1] - 2 * grid[mid - 1] - grid[down - 1];
      const south = grid[down - 1] + 2 * grid[down] + grid[down + 1] - grid[up - 1] - 2 * grid[up] - grid[up + 1];
      out[y * size + x] = Math.hypot(east, south) / denom;
    }
  }
  return out;
}

export interface SlopeTile {
  rgba: Uint8ClampedArray<ArrayBuffer>;
  /** Shown slope angle per pixel. */
  degrees: Float32Array;
  size: number;
  min: number;
  max: number;
}

/**
 * One tile of the slope layer from its terrain tile. The slope is measured on all pixels of the
 * terrain. Only then it is averaged to the size of the map tile, or steep faces would fade out.
 */
export function renderSlopeTile(elevations: Float32Array, demSize: number, z: number, y: number): SlopeTile {
  const metersPerPixel = metersPerPixelAtLat(tileYToLat(y + 0.5, z), z, demSize);
  const tangents = slopeTangents(elevations, demSize, metersPerPixel);
  const gain = slopeGain(metersPerPixel);
  // The finest tiles are enlarged by close views and keep all pixels
  const size = z >= SLOPE_MAX_ZOOM ? demSize : Math.min(demSize, OUT_SIZE);
  const step = demSize / size;
  const degrees = new Float32Array(size * size);
  const rgba = new Uint8ClampedArray(size * size * 4);
  let min = Infinity;
  let max = -Infinity;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let sum = 0;
      for (let j = 0; j < step; j++) {
        for (let i = 0; i < step; i++) sum += tangents[(py * step + j) * demSize + px * step + i];
      }
      const deg = toDeg((gain * sum) / (step * step));
      const p = py * size + px;
      degrees[p] = deg;
      rgba.set(slopeAngleToRgba(deg), p * 4);
      if (deg < min) min = deg;
      if (deg > max) max = deg;
    }
  }
  return { rgba, degrees, size, min, max };
}
