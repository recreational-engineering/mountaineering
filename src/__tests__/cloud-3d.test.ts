import type { CustomRenderMethodInput, Map as MapLibreMap } from 'maplibre-gl';
import { describe, expect, it } from 'vitest';
import {
  buildCloudField,
  CLOUD_3D_MAX_ALT_M,
  FIELD_COLS,
  FIELD_ROWS,
  layersOfColumn,
  type CloudColumn,
} from '../data/cloud-field';
import {
  buildTiles,
  cameraZ,
  Cloud3DLayer,
  DEPTH_PUSH,
  isBoxInView,
  patternRange,
  sortTiles,
} from '../map/cloud-3d-layer';
import {
  CLOUD_BOUNDS,
  lookUpRow,
  meshCellSize,
  NOISE_LAYERS,
  NOISE_NORM,
  NOISE_OFFSETS,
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

describe('tiles of the cloud mesh, which only skip work that cannot be seen', () => {
  const patternAt = (x: number, y: number, offset: readonly number[]) =>
    NOISE_LAYERS.reduce((sum, { perUnit, angle, weight }) => {
      const [cos, sin] = [Math.cos(angle) * perUnit, Math.sin(angle) * perUnit];
      const noise = sampleNoise(getNoiseValues(), x * cos - y * sin + offset[0], x * sin + y * cos + offset[1]);
      return sum + weight * noise;
    }, 0) / NOISE_NORM.all;

  it('knows the limits of the pattern in every square', () => {
    for (const size of [1e-6, 1.15e-5, 9e-5, 7e-4, 6e-3]) {
      for (const [x, y] of [[0.0011, -0.0007], [-0.013, 0.004], [0.0123, 0.0061]]) {
        const [lo, hi] = patternRange(x, y, size, NOISE_OFFSETS.mid, true);
        let lowest = Infinity;
        let highest = -Infinity;
        for (let i = 0; i < 400; i++) {
          const n = patternAt(x + ((i % 20) / 19) * size, y + (Math.floor(i / 20) / 19) * size, NOISE_OFFSETS.mid);
          lowest = Math.min(lowest, n);
          highest = Math.max(highest, n);
        }
        expect(lowest).toBeGreaterThanOrEqual(lo - 1e-6);
        expect(highest).toBeLessThanOrEqual(hi + 1e-6);
      }
    }
  });

  // Every kind of place: clear, scattered, broken, closed, and steep changes between them
  const values = new Float32Array(FIELD_COLS * FIELD_ROWS * 4);
  for (let i = 0; i < FIELD_COLS * FIELD_ROWS; i++) {
    const wave = 0.5 + 0.8 * Math.sin((i % FIELD_COLS) * 0.31) * Math.cos(Math.floor(i / FIELD_COLS) * 0.23);
    values.set([Math.max(0, Math.min(1, wave)), 1, 2, 0], i * 4);
  }
  const none = new Float32Array(values.length);

  it('leaves out no cloud and calls no tile closed that has a gap, at every zoom', () => {
    for (const zoom of [6, 9, 11, 13]) {
      const edgeDetail = zoom >= 8;
      const near = 24 * PATCH_CELLS * meshCellSize(zoom);
      const patches = selectPatches(0.001, -0.002, meshCellSize(zoom), (x0, y0, x1, y1) =>
        x1 > 0.001 - near && x0 < 0.001 + near && y1 > -0.002 - near && y0 < -0.002 + near
      );
      const tiles = buildTiles(patches, edgeDetail);
      const { data, counts } = sortTiles(tiles, values, 0);
      const [closed, edge] = counts;
      const kinds = new Map<string, 'closed' | 'edge'>();
      for (let i = 0; i < closed + edge; i++) kinds.set(`${data[i * 4]} ${data[i * 4 + 1]}`, i < closed ? 'closed' : 'edge');
      const seen = { closed: 0, edge: 0, clear: 0 };
      let wrong = 0;
      const covered = new Uint8Array(6);
      for (const { corner: [x, y, cell], crossesBounds } of tiles) {
        const kind = kinds.get(`${Math.fround(x)} ${Math.fround(y)}`) ?? 'clear';
        seen[kind]++;
        if (kind === 'edge' || crossesBounds) continue;
        for (let r = 0; r < 6; r++) {
          lookUpRow({ low: values, mid: none }, x, (2 * cell) / 5, y + (r * 2 * cell) / 5, 6, edgeDetail, null, covered);
          for (const c of covered) if (c !== (kind === 'closed' ? 1 : 0)) wrong++;
        }
      }
      expect(wrong).toBe(0);
      expect(seen.clear).toBeGreaterThan(0);
      expect(seen.edge).toBeGreaterThan(0);
      if (zoom >= 9) expect(seen.closed).toBeGreaterThan(0);
      if (zoom >= 11) expect(seen.edge).toBeLessThan(tiles.length / 2);
    }
  });

  it('draws undersides only where they can be seen', () => {
    const tiles = buildTiles(selectPatches(0, 0, meshCellSize(9)), true);
    const undersidesOf = (kind: 'none' | 'nearEdges' | 'all') => sortTiles(tiles, values, 0, undefined, kind).counts.slice(2);
    const [closed, edge] = sortTiles(tiles, values, 0).counts;
    expect(undersidesOf('all')).toEqual([closed, edge]);
    expect(undersidesOf('none')).toEqual([0, 0]);
    expect(undersidesOf('nearEdges')[0]).toBeLessThan(closed);
    expect(undersidesOf('nearEdges')[1]).toBe(edge);
  });

  it('finds the height of the camera', () => {
    // Looks straight down from (3, 4, 5): x and y of the clip space are the offsets, w the depth
    const matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, -1, -3, -4, 4, 5];
    expect(cameraZ(matrix)).toBeCloseTo(5);
  });
});

describe('depth of the cloud surface', () => {
  it('leaves room for rounding between the two passes, which showed as flickering holes on phones', () => {
    // Records the depth state of every draw. Constants answer with their own name.
    const draws: Array<Record<string, unknown>> = [];
    const state: Record<string, unknown> = {};
    const calls: Record<string, (...args: unknown[]) => unknown> = {
      getUniformLocation: (_program, name) => name,
      getAttribLocation: () => 0,
      getShaderParameter: () => true,
      getProgramParameter: () => true,
      uniform1f: (name, value) => (state[name as string] = value),
      uniform1i: (name, value) => (state[name as string] = value),
      depthFunc: (value) => (state.depthFunc = value),
      depthMask: (value) => (state.depthMask = value),
      colorMask: (value) => (state.inColor = value),
      drawElementsInstanced: () => draws.push({ ...state }),
    };
    const gl = new Proxy({} as WebGL2RenderingContext, {
      get: (_target, key: string) => (/^[A-Z]/.test(key) ? key : (calls[key] ?? (() => ({})))),
    });
    const map = {
      getCanvas: () => ({ addEventListener: () => {} }),
      triggerRepaint: () => {},
      getTerrain: () => null,
      getZoom: () => 9,
      getCenter: () => ({ lng: 11, lat: 46.5 }),
      getPitch: () => 60,
    } as unknown as MapLibreMap;

    const values = new Float32Array(FIELD_COLS * FIELD_ROWS * 4);
    for (let i = 0; i < values.length; i += 4) values.set([(i / 4) % FIELD_COLS < FIELD_COLS / 2 ? 0.5 : 1, 1, 2, 0], i);
    const layer = new Cloud3DLayer();
    layer.onAdd(map);
    layer.setVisible(true);
    layer.setField({ low: values, mid: values } as Parameters<Cloud3DLayer['setField']>[0]);
    // Looks straight down on the whole area
    const mainMatrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, -1, -0.5, -0.35, 1, 1];
    layer.render(gl, { defaultProjectionData: { mainMatrix } } as unknown as CustomRenderMethodInput);

    const depth = draws.filter((d) => !d.inColor);
    const color = draws.filter((d) => d.inColor);
    expect(depth.length).toBeGreaterThan(0);
    expect(color.length).toBe(depth.length);
    for (const d of draws) expect(d).toMatchObject({ depthFunc: 'LEQUAL', depthMask: true });
    for (const d of depth) expect(d.u_push).toBe(DEPTH_PUSH);
    for (const d of color) expect(d.u_push).toBe(0);
    // Without the exact test, every pass has to find the gaps itself
    const kinds = (list: typeof draws) => new Set(list.map((d) => d.u_mode));
    expect(kinds(depth).size).toBe(2);
    expect(kinds(color).size).toBe(2);
    // Rounding reaches about 10 steps of a 24 bit depth buffer
    expect(DEPTH_PUSH / 2).toBeGreaterThan(30 / 2 ** 24);
  });
});
