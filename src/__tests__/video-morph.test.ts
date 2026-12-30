import { describe, expect, it } from 'vitest';
import { mixCloudFields, type CloudField } from '../data/cloud-field';
import { renderCloudTileRgba } from '../data/cloud-overlay';
import {
  FINEST_LEVEL,
  latticeToLngLat,
  OVERVIEW_LEVEL,
  parseSurfaceNode,
  SurfaceWeatherStore,
} from '../data/surface-weather';
import { interpolateGrid } from '../video/interpolate';
import { cloudsOf, coveredShare, isRed, makeGrid, tileAt, type PointOpts } from './cloud-fixtures';

const BBOX: [number, number, number, number] = [10.5, 46.8, 12.5, 47.8];
const low = (pct: number): PointOpts => ({ cloudTotal: pct, cloudLow: pct, cloud850: pct });
const mid = (pct: number): PointOpts => ({ cloudTotal: pct, cloudMid: pct, cloud700: pct });
const TILE = { ...tileAt(11.4, 47.27, 8), tileSize: 256 };

describe('3D clouds between two forecast hours', () => {
  const west = (edge: number) => (lng: number) => (lng < edge ? low(90) : {});
  const cases: Array<[string, CloudField, CloudField]> = [
    ['forming', cloudsOf({}), cloudsOf(low(70))],
    ['dissolving', cloudsOf(low(70)), cloudsOf({})],
    ['closing up', cloudsOf(low(30)), cloudsOf(low(100))],
    ['moving in from the west', cloudsOf(west(10)), cloudsOf(west(13))],
    ['a low deck giving way to a high one', cloudsOf(low(60)), cloudsOf(mid(60))],
  ];

  it('shows exactly the forecast clouds on the hour', () => {
    for (const [, a, b] of cases) {
      expect(mixCloudFields(a, b, 0)).toBe(a);
      expect(mixCloudFields(a, b, 1)).toBe(b);
    }
  });

  it('never lets a cloud pop in, vanish or leap from one video frame to the next', () => {
    for (const [name, a, b] of cases) {
      let before = coveredShare(a, TILE);
      let largest = 0;
      for (let i = 1; i <= 30; i++) {
        const now = coveredShare(mixCloudFields(a, b, i / 30), TILE);
        largest = Math.max(largest, Math.abs(now - before));
        before = now;
      }
      expect(largest, name).toBeLessThan(0.1);
    }
  });

  it('grows a forming cloud outwards from its core, without moving it', () => {
    const [, a, b] = cases[0];
    const redAt = (t: number) => {
      const { rgba } = renderCloudTileRgba({ field: mixCloudFields(a, b, t), ...TILE });
      return Array.from({ length: rgba.length / 4 }, (_, i) => isRed(rgba, i));
    };
    const early = redAt(0.4);
    const late = redAt(0.8);
    expect(early.some(Boolean)).toBe(true);
    expect(early.every((red, i) => !red || late[i])).toBe(true);
    expect(late.filter(Boolean).length).toBeGreaterThan(early.filter(Boolean).length * 1.3);
  });

  it('lifts a cloud deck that rises between the hours', () => {
    const a = cloudsOf({ ...low(90), gh850: 1400 });
    const b = cloudsOf({ ...low(90), gh850: 1900 });
    const topKm = (f: CloudField) => f.low[2];
    expect(topKm(b)).toBeGreaterThan(topKm(a) + 0.3);
    expect(topKm(mixCloudFields(a, b, 0.5))).toBeCloseTo((topKm(a) + topKm(b)) / 2, 2);
  });

  it('forms a new deck at its own altitude', () => {
    const [, a, b] = cases[4];
    expect(mixCloudFields(a, b, 0.2).mid[1]).toBeCloseTo(b.mid[1], 1);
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
