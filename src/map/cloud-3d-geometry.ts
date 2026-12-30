import { ALPS_WEATHER_BBOX } from '../config/alps';
import {
  CLOUD_3D_MAX_ALT_M,
  FIELD_COLS,
  FIELD_ROWS,
  fieldPosition,
  type CloudField,
} from '../data/cloud-field';
import { getNoiseValues, sampleNoise } from './cloud-noise';

const EARTH_CIRCUMFERENCE_M = 40075016.68557849;

export function mercatorXfromLng(lng: number): number {
  return (180 + lng) / 360;
}

export function mercatorYfromLat(lat: number): number {
  const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
  return (
    (180 -
      (180 / Math.PI) *
        Math.log(Math.tan(Math.PI / 4 + (clamped * Math.PI) / 360))) /
    360
  );
}

export function mercatorZfromAltitude(altitudeM: number, lat: number): number {
  const circumAtLat = EARTH_CIRCUMFERENCE_M * Math.cos((lat * Math.PI) / 180);
  return altitudeM / circumAtLat;
}

/** All cloud coordinates are Mercator offsets from here, which keeps them exact on the GPU. */
export const CLOUD_ORIGIN_X = mercatorXfromLng(11.0);
export const CLOUD_ORIGIN_Y = mercatorYfromLat(46.5);

/** The area with a forecast, relative to the origin. y grows towards the south. */
export const CLOUD_BOUNDS = {
  minX: mercatorXfromLng(ALPS_WEATHER_BBOX[0]) - CLOUD_ORIGIN_X,
  maxX: mercatorXfromLng(ALPS_WEATHER_BBOX[2]) - CLOUD_ORIGIN_X,
  minY: mercatorYfromLat(ALPS_WEATHER_BBOX[3]) - CLOUD_ORIGIN_Y,
  maxY: mercatorYfromLat(ALPS_WEATHER_BBOX[1]) - CLOUD_ORIGIN_Y,
} as const;

/**
 * The noise texture laid over the ground three times. `perUnit` is its repeats per Mercator unit:
 * about every 320 km for cloud fields, 57 km for single clouds and 9 km for their ragged edge.
 */
export const NOISE_LAYERS = [
  { perUnit: 86, angle: 0.4, weight: 0.72 },
  { perUnit: 480, angle: 1.3, weight: 0.6 },
  { perUnit: 3100, angle: 2.5, weight: 0.1 },
] as const;
/** High cloud comes in wide sheets, so it uses the larger patterns only. */
export const HIGH_NOISE_WEIGHTS = [0.9, 0.35, 0] as const;
/** Different parts of the texture, so that the layers do not lie exactly above each other. */
export const NOISE_OFFSETS = {
  low: [0.13, 0.37],
  mid: [0.61, 0.83],
  high: [0.29, 0.71],
} as const;
const [W0, W1, W2] = NOISE_LAYERS.map((l) => l.weight);
/** Brings the sum of the layers back to a standard normal distribution. */
export const NOISE_NORM = { all: Math.hypot(W0, W1, W2), withoutEdge: Math.hypot(W0, W1) } as const;
/** Below this zoom the ragged edge is smaller than a pixel and left out. */
export const EDGE_DETAIL_MIN_ZOOM = 8;

/** Shape of a cloud from its edge inwards. `u_` of the shader and the ground overlay share these. */
export const CLOUD_SHAPE = {
  /** Height of the cloud's rim within the layer: flat below, domed above. */
  rim: 0.25,
  /** Distance from the edge, as a share of the pattern, after which the top is at full height. */
  domeWidth: 0.45,
  baseWidth: 0.08,
  billow: 0.22,
  billowWeights: [0.7, 0.2],
  billowLimit: 1.5,
  /** A closed layer keeps some thickness everywhere. */
  closedFrom: 0.97,
  closedThickness: 0.15,
} as const;

/** Share of a standard normal distribution below n (error under 0.0002). */
export function normalShare(n: number): number {
  return 1 / (1 + Math.exp(-n * (1.5976 + 0.07056 * n * n)));
}

const transforms = NOISE_LAYERS.map((l) => ({
  cos: Math.cos(l.angle) * l.perUnit,
  sin: Math.sin(l.angle) * l.perUnit,
}));
const [T0, T1, T2] = transforms;
const HIGH_NORM = Math.hypot(...HIGH_NOISE_WEIGHTS);

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Forecast values along one row of places, interpolated in the north-south direction. */
function blendRow(values: Float32Array, r: number, fr: number, c0: number, c1: number, out: Float32Array): void {
  const south = r * FIELD_COLS * 4;
  const north = south + FIELD_COLS * 4;
  for (let k = c0 * 4, o = 0; k < (c1 + 1) * 4; k++, o++) {
    out[o] = values[south + k] + (values[north + k] - values[south + k]) * fr;
  }
}

const lowRow = new Float32Array(FIELD_COLS * 4);
const midRow = new Float32Array(FIELD_COLS * 4);

/**
 * Looks straight up from `count` places in a west-east row and writes 1 to `covered` where a cloud
 * is above, at whatever altitude, otherwise 0. Coordinates are Mercator offsets from the origin.
 * The 3D layer evaluates the same formula for each of its pixels, so the edge of the ground
 * overlay is exactly the vertical projection of the clouds.
 */
export function lookUpRow(
  field: CloudField,
  x0: number,
  dx: number,
  y: number,
  count: number,
  edgeDetail: boolean,
  groundM: Float32Array | null,
  covered: Uint8Array
): void {
  covered.fill(0);
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + CLOUD_ORIGIN_Y)))) * 180) / Math.PI;
  const lngOf = (x: number) => (x + CLOUD_ORIGIN_X) * 360 - 180;
  const { col: colStart, row } = fieldPosition(lngOf(x0), lat);
  const colStep = fieldPosition(lngOf(x0 + dx), lat).col - colStart;
  if (row < 0 || row > FIELD_ROWS - 1) return;
  const r = Math.min(FIELD_ROWS - 2, Math.floor(row));
  const c0 = clamp(Math.floor(colStart), 0, FIELD_COLS - 2);
  const c1 = clamp(Math.floor(colStart + colStep * (count - 1)) + 1, c0 + 1, FIELD_COLS - 1);
  blendRow(field.low, r, row - r, c0, c1, lowRow);
  blendRow(field.mid, r, row - r, c0, c1, midRow);

  const tex = getNoiseValues();
  const norm = edgeDetail ? NOISE_NORM.all : NOISE_NORM.withoutEdge;
  const s = CLOUD_SHAPE;

  for (let i = 0; i < count; i++) {
    const col = colStart + colStep * i;
    if (col < 0 || col > FIELD_COLS - 1) continue;
    const c = Math.min(c1 - 1, Math.floor(col));
    const t = col - c;
    const k = (c - c0) * 4;
    const x = x0 + dx * i;
    const ground = groundM ? groundM[i] : -Infinity;

    const highCover = lowRow[k + 3] + (lowRow[k + 7] - lowRow[k + 3]) * t;
    if (highCover > 0) {
      const [u, v] = NOISE_OFFSETS.high;
      const n =
        (HIGH_NOISE_WEIGHTS[0] * sampleNoise(tex, x * T0.cos - y * T0.sin + u, x * T0.sin + y * T0.cos + v) +
          HIGH_NOISE_WEIGHTS[1] * sampleNoise(tex, x * T1.cos - y * T1.sin + u, x * T1.sin + y * T1.cos + v)) /
        HIGH_NORM;
      if (normalShare(n) > 1 - highCover) {
        covered[i] = 1;
        continue;
      }
    }

    for (let layer = 0; layer < 2; layer++) {
      const values = layer === 0 ? lowRow : midRow;
      const cover = values[k] + (values[k + 4] - values[k]) * t;
      if (cover <= 0) continue;
      const baseM = (values[k + 1] + (values[k + 5] - values[k + 1]) * t) * 1000;
      const thicknessM = (values[k + 2] + (values[k + 6] - values[k + 2]) * t) * 1000 - baseM;
      if (ground >= baseM + thicknessM * (1 + s.billow * s.billowLimit)) continue;

      const [u, v] = layer === 0 ? NOISE_OFFSETS.low : NOISE_OFFSETS.mid;
      const broad = sampleNoise(tex, x * T0.cos - y * T0.sin + u, x * T0.sin + y * T0.cos + v);
      const single = sampleNoise(tex, x * T1.cos - y * T1.sin + u, x * T1.sin + y * T1.cos + v);
      const edge = edgeDetail
        ? sampleNoise(tex, x * T2.cos - y * T2.sin + u, x * T2.sin + y * T2.cos + v)
        : 0;
      const inside = normalShare((W0 * broad + W1 * single + W2 * edge) / norm) - (1 - cover);
      if (inside <= 0) continue;

      const closed = clamp((cover - s.closedFrom) / (1 - s.closedFrom), 0, 1);
      const rise = Math.min(1, (inside + closed * s.closedThickness) / s.domeWidth);
      const billow = clamp(
        s.billowWeights[0] * single + s.billowWeights[1] * edge,
        -s.billowLimit,
        s.billowLimit
      );
      const dome = (1 - (1 - rise) * (1 - rise)) * (1 + s.billow * billow);
      const topM = Math.min(CLOUD_3D_MAX_ALT_M, baseM + thicknessM * (s.rim + (1 - s.rim) * dome));
      if (topM > ground) {
        covered[i] = 1;
        break;
      }
    }
  }
}

/** Quads per patch side. */
export const PATCH_CELLS = 16;
/** Patches of one size reach this many patch widths from the map centre. */
const PATCH_REACH = 4;
export const PATCH_STRIDE_FLOATS = 4;

export interface CloudPatches {
  /** Per patch: x, y (north-west corner, relative to the origin), cell size, reach of this size. */
  data: Float32Array;
  count: number;
}

/**
 * The mesh that carries the cloud surface: small cells near the map centre and larger ones further
 * away. It only sets how finely the surface is drawn. Where the clouds are does not depend on it.
 */
export function selectPatches(
  centerX: number,
  centerY: number,
  cellSize: number,
  isVisible: (minX: number, minY: number, maxX: number, maxY: number) => boolean = () => true
): CloudPatches {
  const b = CLOUD_BOUNDS;
  const reachOf = (level: number) => PATCH_REACH * PATCH_CELLS * cellSize * 2 ** level;
  const span = Math.max(
    Math.abs(centerX - b.minX),
    Math.abs(b.maxX - centerX),
    Math.abs(centerY - b.minY),
    Math.abs(b.maxY - centerY)
  );
  let root = 0;
  while (reachOf(root) < span) root++;

  const out: number[] = [];
  const visit = (level: number, col: number, row: number) => {
    const cell = cellSize * 2 ** level;
    const size = PATCH_CELLS * cell;
    const x = col * size;
    const y = row * size;
    if (x >= b.maxX || y >= b.maxY || x + size <= b.minX || y + size <= b.minY) return;
    if (!isVisible(x, y, x + size, y + size)) return;
    const distance = Math.max(x - centerX, centerX - x - size, y - centerY, centerY - y - size, 0);
    if (level === 0 || distance > reachOf(level - 1)) {
      out.push(x, y, cell, reachOf(level));
      return;
    }
    for (let k = 0; k < 4; k++) visit(level - 1, col * 2 + (k & 1), row * 2 + (k >> 1));
  };
  const rootSize = PATCH_CELLS * cellSize * 2 ** root;
  for (let row = Math.floor(b.minY / rootSize); row * rootSize < b.maxY; row++) {
    for (let col = Math.floor(b.minX / rootSize); col * rootSize < b.maxX; col++) visit(root, col, row);
  }
  return { data: new Float32Array(out), count: out.length / PATCH_STRIDE_FLOATS };
}

/** Mercator size of a mesh cell: about 6 to 12 pixels, in steps so that zooming rarely changes it. */
export function meshCellSize(zoom: number): number {
  return 6 / (512 * 2 ** Math.floor(Math.max(4, Math.min(14, zoom))));
}
