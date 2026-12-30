import { describe, expect, it } from 'vitest';
import { CLOUD_CLEAR_GREEN_RGBA } from '../config/scales';
import { rasterizeCloudTops, renderCloudTileRgba } from '../data/cloud-overlay';
import {
  FINEST_LEVEL,
  latticeToLngLat,
  OVERVIEW_LEVEL,
  parseSurfaceNode,
  SurfaceWeatherStore,
} from '../data/surface-weather';
import {
  altitudeFromMercatorZ,
  buildCloudField,
  PUFF_INSTANCE_STRIDE_FLOATS as STRIDE,
  type CloudField,
} from '../map/cloud-3d-geometry';
import { createCloudMorph } from '../map/cloud-morph';
import { interpolateGrid } from '../video/interpolate';
import { makeGrid, type PointOpts } from './cloud-fixtures';

const BBOX: [number, number, number, number] = [10.5, 46.8, 12.5, 47.8];
const fieldOf = (opts: PointOpts | ((lng: number, lat: number) => PointOpts)) =>
  buildCloudField(makeGrid('clouds', BBOX, opts, 5, 5), 0);
const low = (pct: number): PointOpts => ({ cloudTotal: pct, cloudLow: pct, cloud850: pct });
const mid = (pct: number): PointOpts => ({ cloudTotal: pct, cloudMid: pct, cloud750: pct });
const TILE = { z: 9, x: 272, y: 179, tileSize: 128 };

function coveredShare(field: CloudField): number {
  const tops = rasterizeCloudTops({ field, ...TILE });
  return tops.filter((v) => v > -Infinity).length / tops.length;
}

/** Largest change of any puff size or position between two moments, in lattice cells. */
function largestJump(p: CloudField, q: CloudField): number {
  let max = 0;
  for (let i = 0; i < p.instances.length; i++) {
    if (i % STRIDE < 4) max = Math.max(max, Math.abs(p.instances[i] - q.instances[i]));
  }
  return max / (0.1 / 360);
}

describe('3D clouds between two forecast hours', () => {
  const cases: Array<[string, CloudField, CloudField]> = [
    ['forming', fieldOf({}), fieldOf(low(70))],
    ['dissolving', fieldOf(low(70)), fieldOf({})],
    ['closing up', fieldOf(low(30)), fieldOf(low(100))],
    ['moving in from the west', fieldOf((l) => (l < 11.2 ? low(90) : {})), fieldOf((l) => (l < 12 ? low(90) : {}))],
    ['a low deck giving way to a high one', fieldOf(low(60)), fieldOf(mid(60))],
  ];

  it('shows exactly the forecast clouds on the hour', () => {
    for (const [, a, b] of cases) {
      const at = createCloudMorph(a, b);
      expect(at(0)).toBe(a);
      expect(at(1)).toBe(b);
    }
  });

  it('starts and ends without a visible jump', () => {
    for (const [name, a, b] of cases) {
      const at = createCloudMorph(a, b);
      expect(Math.abs(coveredShare(at(1e-6)) - coveredShare(a)), name).toBeLessThan(0.005);
      expect(Math.abs(coveredShare(at(1 - 1e-6)) - coveredShare(b)), name).toBeLessThan(0.005);
    }
  });

  it('never lets a cloud pop in, vanish or leap from one video frame to the next', () => {
    for (const [name, a, b] of cases) {
      const at = createCloudMorph(a, b);
      const frames = Array.from({ length: 29 }, (_, i) => at((i + 1) / 30));
      for (let i = 1; i < frames.length; i++) {
        expect(frames[i].puffCount).toBe(frames[0].puffCount);
        // A cell is about 7 km wide
        expect(largestJump(frames[i - 1], frames[i]), name).toBeLessThan(0.15);
      }
    }
  });

  it('changes the clouds one after another, not all at once', () => {
    const [, a, b] = cases[0];
    const quarter = createCloudMorph(a, b)(0.25);
    const radii = Array.from({ length: quarter.puffCount }, (_, i) => quarter.instances[i * STRIDE + 2]);
    expect(radii.some((r) => r === 0)).toBe(true);
    expect(radii.some((r) => r > 0)).toBe(true);
  });

  it('lifts a cloud deck that rises between the hours', () => {
    const a = fieldOf({ ...low(90), gh850: 1400 });
    const b = fieldOf({ ...low(90), gh850: 1900 });
    const meanTopM = (f: CloudField) => {
      let sum = 0;
      for (let i = 0; i < f.puffCount; i++) sum += altitudeFromMercatorZ(f.instances[i * STRIDE + 5], 47.3);
      return sum / f.puffCount;
    };
    const half = meanTopM(createCloudMorph(a, b)(0.5));
    expect(meanTopM(b)).toBeGreaterThan(meanTopM(a) + 100);
    expect(half).toBeCloseTo((meanTopM(a) + meanTopM(b)) / 2, -1);
  });

  it('keeps the edge of the green ground exactly below the morphing clouds', () => {
    const field = createCloudMorph(cases[2][1], cases[2][2])(0.4);
    const tops = rasterizeCloudTops({ field, ...TILE });
    const { rgba } = renderCloudTileRgba({ field, ...TILE });
    let green = 0;
    for (let i = 0; i < tops.length; i++) {
      const isGreen = rgba[i * 4 + 3] === CLOUD_CLEAR_GREEN_RGBA[3];
      expect(isGreen).toBe(tops[i] === -Infinity);
      if (isGreen) green++;
    }
    expect(green).toBeGreaterThan(0);
    expect(green).toBeLessThan(tops.length);
  });

  it('keeps every puff inside the bounds that decide what is drawn', () => {
    for (const [, a, b] of cases) {
      const field = createCloudMorph(a, b)(0.5);
      expect(field.blocks.reduce((n, k) => n + k.count, 0)).toBe(field.puffCount);
      for (const block of field.blocks) {
        for (let i = block.start; i < block.start + block.count; i++) {
          const x = field.instances[i * STRIDE];
          const rx = field.instances[i * STRIDE + 2];
          expect(x - rx).toBeGreaterThanOrEqual(block.minX - 1e-9);
          expect(x + rx).toBeLessThanOrEqual(block.maxX + 1e-9);
        }
      }
    }
  });
});

describe('forecast values between two hours', () => {
  const grid = makeGrid('g', BBOX);
  grid.times = ['2026-12-30T12:00', '2026-12-30T13:00'];
  for (const pt of grid.points) {
    pt.times = grid.times;
    pt.windSpeedKmh = Float32Array.of(20, 40);
    pt.windDirectionDeg = Float32Array.of(350, 30);
  }

  it('equals the raw forecast on the hour and lies evenly between otherwise', () => {
    const read = (t: number) => interpolateGrid(grid, 0, 1, t).points[3].windSpeedKmh[0];
    expect([0, 0.25, 0.5, 1].map(read)).toEqual([20, 25, 30, 40]);
  });

  it('turns the wind the short way through north', () => {
    const read = (t: number) => interpolateGrid(grid, 0, 1, t).points[0].windDirectionDeg[0];
    expect(read(0.5)).toBeCloseTo(10);
    expect(read(0.25)).toBeCloseTo(0);
  });
});

describe('temperature, precipitation and wind between two hours', () => {
  const store = new SurfaceWeatherStore();
  const node = parseSurfaceNode(
    {
      elevation: 0,
      hourly: {
        time: ['2026-12-30T12:00', '2026-12-30T13:00', '2026-12-30T15:00'],
        soil_temperature_0cm: [-4, 2, 5],
        precipitation: [0, 3, null],
        wind_speed_10m: [20, 20, 20],
        wind_direction_10m: [350, 30, 30],
      },
    },
    Date.now()
  )!;
  const step = 1 << (FINEST_LEVEL - OVERVIEW_LEVEL);
  for (const x of [0, step]) for (const y of [0, step]) store.putNode(x, y, node);
  const { lng, lat } = latticeToLngLat(step / 2, step / 2);
  const read = (layer: 'temp' | 'precip' | 'wind', time: string) =>
    store.sample(layer, lng, lat, time)?.value;

  it('equals the raw forecast on the hour and lies evenly between otherwise', () => {
    expect(read('temp', '2026-12-30T12:00')).toBeCloseTo(-4);
    expect(read('temp', '2026-12-30T12:20:00')).toBeCloseTo(-2);
    expect(read('precip', '2026-12-30T12:30:00')).toBeCloseTo(1.5);
    expect(read('temp', '2026-12-30T13:00:00')).toBeCloseTo(2);
    expect(store.sampleWindFromDeg(lng, lat, '2026-12-30T12:30:00')).toBeCloseTo(10);
  });

  it('gives no value across a gap in the forecast', () => {
    expect(read('temp', '2026-12-30T13:30:00')).toBeUndefined();
    expect(read('temp', '2026-12-30T15:00')).toBeCloseTo(5);
    expect(read('precip', '2026-12-30T15:00')).toBeUndefined();
  });
});
