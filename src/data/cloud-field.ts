import { ALPS_WEATHER_BBOX } from '../config/alps';

/** Forecast raster behind the clouds: about 3 km between points, south-west corner first. */
export const FIELD_COLS = 257;
export const FIELD_ROWS = 161;
const FIELD_POINTS = FIELD_COLS * FIELD_ROWS;

/** Everything up to this altitude is drawn in 3D. */
export const CLOUD_3D_MAX_ALT_M = 4000;
/** Two cloud layers are drawn in 3D: one below this altitude and one above it. */
const LOW_LAYER_MAX_M = 2300;
/** From this forecast cover on (about 7 of 8 parts of the sky) a layer is drawn without gaps. */
export const OVERCAST_MIN = 0.85;
/** Up to this cover the share of the ground below the clouds equals the forecast. */
export const SCATTERED_MAX = 0.5;
/** Stops an altitude from being undefined where there is no cloud. */
const WEIGHT_EPS = 0.02;

/** Forecast at one point and hour. Cover is 0 to 1, NaN where the forecast has no value. */
export interface CloudColumn {
  low: number;
  mid: number;
  high: number;
  levelCover: ArrayLike<number>;
  levelHeightM: ArrayLike<number>;
  elevationM: number;
}

/** Cover (0 to 1), base and top (m ASL) of the lower and the upper 3D layer, and cover above. */
export interface CloudLayers {
  low: { cover: number; baseM: number; topM: number };
  mid: { cover: number; baseM: number; topM: number };
  above4000: number;
}

/**
 * All clouds at one moment. `low` and `mid` hold four values per raster point: the drawn cover
 * (0 to 1), base and top in km ASL, and in `low` also the drawn cover above 4000 m.
 */
export interface CloudField {
  readonly low: Float32Array;
  readonly mid: Float32Array;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function smoothstep(lo: number, hi: number, v: number): number {
  const t = clamp((v - lo) / (hi - lo), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Cover as it is drawn. Traces of cloud are left out, and a nearly closed layer is closed, so that
 * it runs along the whole valley instead of showing pinholes.
 */
export function drawnCover(cover: number): number {
  const c = clamp(cover, 0, 1);
  const shown = c * smoothstep(0.03, 0.1, c);
  return shown + (1 - shown) * smoothstep(SCATTERED_MAX, OVERCAST_MIN, c);
}

/** Cover-weighted mean altitude and spread of some forecast levels. */
function verticalExtent(
  column: CloudColumn,
  weightOf: (i: number, heightM: number) => number,
  fallbackM: number
): { meanM: number; spreadM: number; maxCover: number } {
  let sum = 1e-4;
  let meanM = sum * fallbackM;
  let maxCover = 0;
  const weights: number[] = [];
  for (let i = 0; i < column.levelCover.length; i++) {
    const cover = column.levelCover[i] || 0;
    const share = weightOf(i, column.levelHeightM[i]);
    const w = cover * cover * share;
    weights.push(w);
    sum += w;
    meanM += w * column.levelHeightM[i];
    maxCover = Math.max(maxCover, cover * share);
  }
  meanM /= sum;
  let variance = 0;
  weights.forEach((w, i) => (variance += (w / sum) * (column.levelHeightM[i] - meanM) ** 2));
  return { meanM, spreadM: Math.sqrt(variance), maxCover };
}

/**
 * Splits a forecast column into the cloud layers of the map. How much cloud there is comes from
 * the model's own low, middle and high cloud cover. The pressure levels say at which altitude.
 */
export function layersOfColumn(column: CloudColumn): CloudLayers {
  const { elevationM } = column;
  // Levels inside the mountain have values too, but there is no cloud there
  const outside = (h: number) => smoothstep(elevationM - 500, elevationM - 100, h);
  // The 600 hPa level lies near 4200 m, so its share changes gradually around 4000 m
  const above = (h: number) => smoothstep(CLOUD_3D_MAX_ALT_M - 100, CLOUD_3D_MAX_ALT_M + 150, h);

  const lower = verticalExtent(
    column,
    (_, h) => (h < LOW_LAYER_MAX_M ? outside(h) : 0),
    clamp(elevationM + 500, 1200, 2100)
  );
  const upper = verticalExtent(
    column,
    (_, h) => (h < LOW_LAYER_MAX_M ? 0 : outside(h) * (1 - above(h))),
    3000
  );
  const top = verticalExtent(column, (_, h) => above(h), 6000);

  const low = Number.isNaN(column.low) ? lower.maxCover : column.low;
  const mid = Number.isNaN(column.mid) ? Math.max(upper.maxCover, top.maxCover) : column.mid;
  const high = Number.isNaN(column.high) ? 0 : column.high;
  // Middle cloud reaches from about 2 to 7 km; without a level that shows it, it counts as below
  const strongest = Math.max(upper.maxCover, top.maxCover);
  const midShare = strongest > 0.02 ? upper.maxCover / strongest : 1;
  const midAboveShare = strongest > 0.02 ? top.maxCover / strongest : 0;

  const lowBase = Math.max(200, lower.meanM - 1.5 * lower.spreadM - 200);
  const midBase = Math.max(1800, upper.meanM - 1.5 * upper.spreadM - 250);
  return {
    low: {
      cover: clamp(low, 0, 1),
      baseM: lowBase,
      topM: Math.max(lowBase + 350, lower.meanM + 1.5 * lower.spreadM + 350),
    },
    mid: {
      cover: clamp(mid * midShare, 0, 1),
      baseM: midBase,
      topM: clamp(upper.meanM + 1.5 * upper.spreadM + 450, midBase + 350, CLOUD_3D_MAX_ALT_M),
    },
    above4000: clamp(Math.max(high, mid * midAboveShare), 0, 1),
  };
}

/** Values per point while a field is built. Altitudes are weighted with the cover. */
const BUILD_STRIDE = 7;

export type LayersAt = (col: number, row: number) => CloudLayers | null;

/**
 * Builds the field from points of several spacings. `levels` go from coarse to fine; each has a
 * step in raster points and returns null where that forecast point is not loaded. Points between
 * loaded ones are interpolated, so finer data only refines its own surroundings.
 */
export function buildCloudField(levels: ReadonlyArray<{ step: number; at: LayersAt }>): CloudField {
  const data = new Float32Array(FIELD_POINTS * BUILD_STRIDE);
  const put = (col: number, row: number, l: CloudLayers) => {
    const o = (row * FIELD_COLS + col) * BUILD_STRIDE;
    const wl = l.low.cover + WEIGHT_EPS;
    const wm = l.mid.cover + WEIGHT_EPS;
    data[o] = l.low.cover;
    data[o + 1] = wl * l.low.baseM;
    data[o + 2] = wl * l.low.topM;
    data[o + 3] = l.mid.cover;
    data[o + 4] = wm * l.mid.baseM;
    data[o + 5] = wm * l.mid.topM;
    data[o + 6] = l.above4000;
  };
  const mean = (col: number, row: number, a: number, b: number) => {
    const o = (row * FIELD_COLS + col) * BUILD_STRIDE;
    const p = a * BUILD_STRIDE;
    const q = b * BUILD_STRIDE;
    for (let k = 0; k < BUILD_STRIDE; k++) data[o + k] = (data[p + k] + data[q + k]) / 2;
  };
  const place = (step: number, at: LayersAt) => {
    for (let row = 0; row < FIELD_ROWS; row += step) {
      for (let col = 0; col < FIELD_COLS; col += step) {
        const layers = at(col, row);
        if (layers) put(col, row, layers);
      }
    }
  };

  let step = levels[0].step;
  place(step, levels[0].at);
  while (step > 1) {
    const half = step / 2;
    for (let row = 0; row < FIELD_ROWS; row += step) {
      for (let col = half; col < FIELD_COLS; col += step) {
        const i = row * FIELD_COLS + col;
        mean(col, row, i - half, i + half);
      }
    }
    for (let row = half; row < FIELD_ROWS; row += step) {
      for (let col = 0; col < FIELD_COLS; col += half) {
        const i = row * FIELD_COLS + col;
        mean(col, row, i - half * FIELD_COLS, i + half * FIELD_COLS);
      }
    }
    step = half;
    const finer = levels.find((l) => l.step === step);
    if (finer) place(step, finer.at);
  }

  const low = new Float32Array(FIELD_POINTS * 4);
  const mid = new Float32Array(FIELD_POINTS * 4);
  for (let row = 0; row < FIELD_ROWS; row++) {
    for (let col = 0; col < FIELD_COLS; col++) {
      const i = row * FIELD_COLS + col;
      const o = i * BUILD_STRIDE;
      // Neighbouring points stand on very different ground. The mean keeps one layer in one piece.
      const sums = [0, 0, 0, 0, 0, 0];
      for (let r = Math.max(0, row - 1); r <= Math.min(FIELD_ROWS - 1, row + 1); r++) {
        for (let c = Math.max(0, col - 1); c <= Math.min(FIELD_COLS - 1, col + 1); c++) {
          const p = (r * FIELD_COLS + c) * BUILD_STRIDE;
          sums[0] += data[p] + WEIGHT_EPS;
          sums[1] += data[p + 1];
          sums[2] += data[p + 2];
          sums[3] += data[p + 3] + WEIGHT_EPS;
          sums[4] += data[p + 4];
          sums[5] += data[p + 5];
        }
      }
      low[i * 4] = drawnCover(data[o]);
      low[i * 4 + 1] = sums[1] / sums[0] / 1000;
      low[i * 4 + 2] = sums[2] / sums[0] / 1000;
      low[i * 4 + 3] = drawnCover(data[o + 6]);
      mid[i * 4] = drawnCover(data[o + 3]);
      mid[i * 4 + 1] = sums[4] / sums[3] / 1000;
      mid[i * 4 + 2] = sums[5] / sums[3] / 1000;
    }
  }
  return { low, mid };
}

/** The clouds at a moment between two forecast hours. Exactly `a` at 0 and `b` at 1. */
export function mixCloudFields(a: CloudField, b: CloudField, t: number): CloudField {
  if (t <= 0 || a === b) return a;
  if (t >= 1) return b;
  const mix = (p: Float32Array, q: Float32Array) => {
    const out = new Float32Array(p.length);
    for (let i = 0; i < p.length; i += 4) {
      out[i] = p[i] + (q[i] - p[i]) * t;
      out[i + 3] = p[i + 3] + (q[i + 3] - p[i + 3]) * t;
      // A forming cloud appears at its own altitude, not halfway to where another one was
      const wq = (q[i] + WEIGHT_EPS) * t;
      const share = wq / (wq + (p[i] + WEIGHT_EPS) * (1 - t));
      out[i + 1] = p[i + 1] + (q[i + 1] - p[i + 1]) * share;
      out[i + 2] = p[i + 2] + (q[i + 2] - p[i + 2]) * share;
    }
    return out;
  };
  return { low: mix(a.low, b.low), mid: mix(a.mid, b.mid) };
}

/** Raster position of a place. Whole numbers are raster points. */
export function fieldPosition(lng: number, lat: number): { col: number; row: number } {
  const [west, south, east, north] = ALPS_WEATHER_BBOX;
  return {
    col: ((lng - west) / (east - west)) * (FIELD_COLS - 1),
    row: ((lat - south) / (north - south)) * (FIELD_ROWS - 1),
  };
}
