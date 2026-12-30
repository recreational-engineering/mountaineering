/**
 * The pattern that decides where between two forecast points a cloud is and where the sky is open.
 *
 * One small periodic texture, laid over the Alps three times at different sizes: large cloud
 * fields, single clouds, and the ragged edge of each cloud. It is anchored to the ground, so no
 * camera move can change it. The 3D layer reads the same texture on the GPU.
 */
export const NOISE_SIZE = 512;
/** Value, slope along u and slope along v (per texture width) for each texel. */
export const NOISE_CHANNELS = 4;

/** Largest cells across one texture. Each further octave halves their size. */
const BASE_CELLS = 8;
const OCTAVES = 4;
const GAIN = 0.55;

function hash(x: number, y: number, salt: number): number {
  let h = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(salt, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);

/** Periodic gradient noise over one texture with `cells` cells per side. */
function addOctave(out: Float32Array, cells: number, amplitude: number, salt: number): void {
  const angles = Float32Array.from(
    { length: cells * cells },
    (_, i) => hash(i % cells, Math.floor(i / cells), salt) * Math.PI * 2
  );
  const gx = angles.map(Math.cos);
  const gy = angles.map(Math.sin);
  const scale = cells / NOISE_SIZE;
  for (let py = 0; py < NOISE_SIZE; py++) {
    const y = (py + 0.5) * scale;
    const y0 = Math.floor(y);
    const fy = y - y0;
    const v = fade(fy);
    const row0 = (y0 % cells) * cells;
    const row1 = ((y0 + 1) % cells) * cells;
    for (let px = 0; px < NOISE_SIZE; px++) {
      const x = (px + 0.5) * scale;
      const x0 = Math.floor(x);
      const fx = x - x0;
      const u = fade(fx);
      const c0 = x0 % cells;
      const c1 = (x0 + 1) % cells;
      const a = gx[row0 + c0] * fx + gy[row0 + c0] * fy;
      const b = gx[row0 + c1] * (fx - 1) + gy[row0 + c1] * fy;
      const c = gx[row1 + c0] * fx + gy[row1 + c0] * (fy - 1);
      const d = gx[row1 + c1] * (fx - 1) + gy[row1 + c1] * (fy - 1);
      out[py * NOISE_SIZE + px] += amplitude * (a + (b - a) * u + (c + (d - c) * u - a - (b - a) * u) * v);
    }
  }
}

/** Inverse of the standard normal distribution (Acklam's central and tail approximations). */
function normalQuantile(p: number): number {
  if (p > 0.5) return -normalQuantile(1 - p);
  if (p < 0.02425) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((-7.784894002430293e-3 * q - 0.3223964580411365) * q - 2.400758277161838) * q -
        2.549732539343734) * q + 4.374664141464968) * q + 2.938163982698783) /
      ((((7.784695709041462e-3 * q + 0.3224671290700398) * q + 2.445134137142996) * q +
        3.754408661907416) * q + 1)
    );
  }
  const q = p - 0.5;
  const r = q * q;
  return (
    ((((((-39.69683028665376 * r + 220.9460984245205) * r - 275.9285104469687) * r +
      138.357751867269) * r - 30.66479806614716) * r + 2.506628277459239) * q) /
    (((((-54.47609879822406 * r + 161.5858368580409) * r - 155.6989798598866) * r +
      66.80131188771972) * r - 13.28068155288572) * r + 1)
  );
}

let texture: Float32Array | null = null;
let values: Float32Array | null = null;

/** RGBA texels. The values follow a standard normal distribution exactly, by rank. */
export function getNoiseTexture(): Float32Array {
  if (texture) return texture;
  const count = NOISE_SIZE * NOISE_SIZE;
  const raw = new Float32Array(count);
  let amplitude = 1;
  for (let o = 0; o < OCTAVES; o++, amplitude *= GAIN) addOctave(raw, BASE_CELLS << o, amplitude, o + 1);

  // The known distribution is what makes the covered share of the ground match the forecast
  const sorted = raw.slice().sort();
  const STEPS = 4096;
  const table = Float32Array.from({ length: STEPS + 1 }, (_, i) =>
    normalQuantile(Math.min(1 - 0.5 / count, Math.max(0.5 / count, i / STEPS)))
  );
  const value = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    let lo = 0;
    let hi = count - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] < raw[i]) lo = mid + 1;
      else hi = mid;
    }
    const at = ((lo + 0.5) / count) * STEPS;
    const k = Math.min(STEPS - 1, Math.floor(at));
    value[i] = table[k] + (table[k + 1] - table[k]) * (at - k);
  }

  const out = new Float32Array(count * NOISE_CHANNELS);
  const wrap = NOISE_SIZE - 1;
  for (let y = 0; y < NOISE_SIZE; y++) {
    for (let x = 0; x < NOISE_SIZE; x++) {
      const i = y * NOISE_SIZE + x;
      const row = y * NOISE_SIZE;
      out[i * 4] = value[i];
      out[i * 4 + 1] = (value[row + ((x + 1) & wrap)] - value[row + ((x - 1) & wrap)]) * 0.5 * NOISE_SIZE;
      out[i * 4 + 2] =
        (value[((y + 1) & wrap) * NOISE_SIZE + x] - value[((y - 1) & wrap) * NOISE_SIZE + x]) * 0.5 * NOISE_SIZE;
    }
  }
  texture = out;
  values = value;
  return out;
}

/** The values of the texture alone. */
export function getNoiseValues(): Float32Array {
  if (!values) getNoiseTexture();
  return values!;
}

/** Smaller versions of the texture, each half as wide, for clouds that are far away. */
export function buildNoiseMipmaps(): Array<{ size: number; data: Float32Array }> {
  const levels = [{ size: NOISE_SIZE, data: getNoiseTexture() }];
  while (levels[levels.length - 1].size > 1) {
    const { size, data } = levels[levels.length - 1];
    const half = size / 2;
    const out = new Float32Array(half * half * 4);
    for (let i = 0; i < out.length; i++) {
      const x = (i >> 2) % half;
      const y = Math.floor((i >> 2) / half);
      const o = (y * 2 * size + x * 2) * 4 + (i & 3);
      out[i] = (data[o] + data[o + 4] + data[o + size * 4] + data[o + size * 4 + 4]) / 4;
    }
    levels.push({ size: half, data: out });
  }
  return levels;
}

/** Bilinear read of the noise values with the same texel layout and wrapping as a repeating GPU texture. */
export function sampleNoise(values: Float32Array, u: number, v: number): number {
  const x = u * NOISE_SIZE - 0.5;
  const y = v * NOISE_SIZE - 0.5;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const wrap = NOISE_SIZE - 1;
  const c0 = x0 & wrap;
  const c1 = (x0 + 1) & wrap;
  const r0 = (y0 & wrap) * NOISE_SIZE;
  const r1 = ((y0 + 1) & wrap) * NOISE_SIZE;
  const top = values[r0 + c0] + (values[r0 + c1] - values[r0 + c0]) * fx;
  const bottom = values[r1 + c0] + (values[r1 + c1] - values[r1 + c0]) * fx;
  return top + (bottom - top) * fy;
}
