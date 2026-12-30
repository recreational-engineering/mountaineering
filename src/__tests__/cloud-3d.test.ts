import { describe, expect, it } from 'vitest';
import {
  buildCloudField,
  CLOUD_3D_MAX_ALT_M,
  FIELD_COLS,
  layersOfColumn,
  type CloudColumn,
} from '../data/cloud-field';
import { isBoxInView } from '../map/cloud-3d-layer';
import {
  CLOUD_BOUNDS,
  meshCellSize,
  normalShare,
  PATCH_CELLS,
  PATCH_STRIDE_FLOATS,
  selectPatches,
} from '../map/cloud-3d-geometry';
import { getNoiseValues, NOISE_SIZE, sampleNoise } from '../map/cloud-noise';

const HEIGHTS = [540, 990, 1460, 1950, 3010, 4200, 5570];
const column = (opts: Partial<CloudColumn>): CloudColumn => ({
  low: 0,
  mid: 0,
  high: 0,
  levelCover: [0, 0, 0, 0, 0, 0, 0],
  levelHeightM: HEIGHTS,
  elevationM: 600,
  ...opts,
});

describe('layersOfColumn (forecast column to cloud layers)', () => {
  it('has no cloud for a clear forecast', () => {
    const l = layersOfColumn(column({}));
    expect([l.low.cover, l.mid.cover, l.above4000]).toEqual([0, 0, 0]);
  });

  it('takes the amount from the low cloud cover and the altitude from the levels', () => {
    const fog = layersOfColumn(column({ low: 0.8, levelCover: [0.9, 0.3, 0, 0, 0, 0, 0] })).low;
    const stratus = layersOfColumn(column({ low: 0.8, levelCover: [0, 0, 0.5, 0.9, 0, 0, 0] })).low;
    expect(fog.cover).toBe(0.8);
    expect(stratus.cover).toBe(0.8);
    expect(fog.topM).toBeLessThan(1200);
    expect(stratus.baseM).toBeGreaterThan(1300);
    expect(stratus.topM).toBeLessThan(2700);
  });

  it('draws a deep layer thicker than a shallow one', () => {
    const thickness = (levelCover: number[]) => {
      const { low } = layersOfColumn(column({ low: 1, levelCover }));
      return low.topM - low.baseM;
    };
    expect(thickness([1, 1, 1, 1, 0, 0, 0])).toBeGreaterThan(thickness([0, 0, 1, 0, 0, 0, 0]) * 2);
  });

  it('does not put a cloud inside the mountain', () => {
    const { low } = layersOfColumn(
      column({ low: 0.9, elevationM: 1800, levelCover: [1, 1, 0.4, 0.8, 0, 0, 0] })
    );
    expect(low.topM).toBeGreaterThan(1900);
  });

  it('splits middle cloud at 4000 m and never draws higher', () => {
    const below = layersOfColumn(column({ mid: 0.7, levelCover: [0, 0, 0, 0, 0.8, 0, 0] }));
    expect(below.mid.cover).toBeCloseTo(0.7);
    expect(below.above4000).toBe(0);
    expect(below.mid.topM).toBeLessThanOrEqual(CLOUD_3D_MAX_ALT_M);
    const above = layersOfColumn(column({ mid: 0.7, levelCover: [0, 0, 0, 0, 0, 0, 0.8] }));
    expect(above.mid.cover).toBe(0);
    expect(above.above4000).toBeCloseTo(0.7);
  });

  it('uses the levels when the model gives no low cloud cover', () => {
    const l = layersOfColumn(column({ low: NaN, mid: NaN, levelCover: [0, 0, 0.6, 0, 0, 0, 0] }));
    expect(l.low.cover).toBeCloseTo(0.6);
  });
});

describe('buildCloudField', () => {
  const uniform = (low: number) => layersOfColumn(column({ low, levelCover: [0, 0, 1, 0, 0, 0, 0] }));

  it('interpolates between coarse points and refines only around finer ones', () => {
    const coarse = { step: 16, at: () => uniform(0.3) };
    const plain = buildCloudField([coarse]);
    const refined = buildCloudField([
      coarse,
      { step: 1, at: (c: number, r: number) => (c >= 100 && c <= 110 && r >= 60 && r <= 70 ? uniform(1) : null) },
    ]);
    const at = (f: typeof plain, c: number, r: number) => f.low[(r * FIELD_COLS + c) * 4];
    expect(at(plain, 105, 65)).toBeCloseTo(0.3);
    expect(at(refined, 105, 65)).toBe(1);
    let changed = 0;
    for (let i = 0; i < plain.low.length; i += 4) if (plain.low[i] !== refined.low[i]) changed++;
    expect(changed).toBe(11 * 11);
  });
});

describe('cloud pattern', () => {
  const values = getNoiseValues();

  it('follows a normal distribution, so that covered ground can match the forecast', () => {
    for (const p of [0.1, 0.3, 0.5, 0.9]) {
      const share = values.filter((v) => normalShare(v) < p).length / values.length;
      expect(share).toBeCloseTo(p, 2);
    }
  });

  it('repeats without a seam', () => {
    let largest = 0;
    for (let i = 0; i < 200; i++) {
      const v = i / 200;
      const step = 0.5 / NOISE_SIZE;
      largest = Math.max(largest, Math.abs(sampleNoise(values, 1 - step, v) - sampleNoise(values, 1 + step, v)));
      expect(sampleNoise(values, 0.3, v)).toBeCloseTo(sampleNoise(values, 2.3, v - 1), 6);
    }
    expect(largest).toBeLessThan(0.5);
  });
});

describe('mesh of the cloud surface', () => {
  const areaOf = (cx: number, cy: number, zoom: number) => {
    const { data, count } = selectPatches(cx, cy, meshCellSize(zoom));
    let area = 0;
    for (let i = 0; i < count; i++) {
      const o = i * PATCH_STRIDE_FLOATS;
      const size = data[o + 2] * PATCH_CELLS;
      const w = Math.min(data[o] + size, CLOUD_BOUNDS.maxX) - Math.max(data[o], CLOUD_BOUNDS.minX);
      const h = Math.min(data[o + 1] + size, CLOUD_BOUNDS.maxY) - Math.max(data[o + 1], CLOUD_BOUNDS.minY);
      area += w * h;
    }
    return { area, count };
  };
  const whole = (CLOUD_BOUNDS.maxX - CLOUD_BOUNDS.minX) * (CLOUD_BOUNDS.maxY - CLOUD_BOUNDS.minY);

  it('covers the whole Alps exactly once from every position and zoom', () => {
    for (const zoom of [5, 8, 11.5, 14]) {
      for (const [x, y] of [[0, 0], [CLOUD_BOUNDS.minX, CLOUD_BOUNDS.maxY], [0.0101, -0.0033]]) {
        const { area, count } = areaOf(x, y, zoom);
        expect(area / whole).toBeCloseTo(1, 4);
        expect(count).toBeLessThan(1300);
      }
    }
  });

  it('puts cells of at most double the size next to each other', () => {
    const { data, count } = selectPatches(0.001, 0.002, meshCellSize(10));
    const patches = Array.from({ length: count }, (_, i) => {
      const [x, y, cell] = data.subarray(i * PATCH_STRIDE_FLOATS);
      return { x, y, cell, size: cell * PATCH_CELLS };
    });
    const eps = 1e-8;
    for (const a of patches) {
      for (const b of patches) {
        const touches =
          a.x <= b.x + b.size + eps && b.x <= a.x + a.size + eps &&
          a.y <= b.y + b.size + eps && b.y <= a.y + a.size + eps;
        if (touches) expect(Math.max(a.cell / b.cell, b.cell / a.cell)).toBeLessThan(2.01);
      }
    }
  });

  it('skips drawing only the patches that are out of view', () => {
    const k = 200;
    const matrix = [k, 0, 0, 0, 0, k, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1];
    const box = (minX: number) => ({ minX, maxX: minX + 0.001, minY: 0, maxY: 0.001, maxZ: 0 });
    expect(isBoxInView(box(0), matrix, 1)).toBe(true);
    expect(isBoxInView(box(-0.0055), matrix, 1)).toBe(true);
    expect(isBoxInView(box(0.0051), matrix, 1)).toBe(false);
  });
});
