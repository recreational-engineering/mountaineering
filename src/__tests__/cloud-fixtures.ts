import { ALPS_WEATHER_BBOX } from '../config/alps';
import type { CloudField } from '../data/cloud-field';
import { CloudForecastStore } from '../data/cloud-forecast';
import { renderCloudTileRgba, type CloudTileParams } from '../data/cloud-overlay';
import { mercatorXfromLng, mercatorYfromLat } from '../map/cloud-3d-geometry';
import type { WeatherGrid, WeatherGridPoint } from '../types';

export interface PointOpts {
  elevation?: number;
  cloudTotal?: number;
  cloudLow?: number;
  cloudMid?: number;
  cloudHigh?: number;
  cloud925?: number;
  cloud850?: number;
  cloud750?: number;
  cloud700?: number;
  cloud600?: number;
  cloud500?: number;
  gh925?: number;
  gh850?: number;
  gh750?: number;
  gh700?: number;
  gh600?: number;
  gh500?: number;
}

export function makePoint(
  lng: number,
  lat: number,
  opts: PointOpts = {}
): WeatherGridPoint {
  const f = (v: number) => new Float32Array([v]);
  return {
    lng,
    lat,
    elevation: opts.elevation ?? 1200,
    times: ['2026-12-30T12:00'],
    snowDepthCm: f(80),
    snowfallCm: f(0),
    cloudTotal: f(opts.cloudTotal ?? 0),
    cloudLow: f(opts.cloudLow ?? 0),
    cloudMid: f(opts.cloudMid ?? 0),
    cloudHigh: f(opts.cloudHigh ?? 0),
    cloud925: f(opts.cloud925 ?? 0),
    cloud850: f(opts.cloud850 ?? 0),
    cloud750: f(opts.cloud750 ?? 0),
    cloud700: f(opts.cloud700 ?? 0),
    cloud600: f(opts.cloud600 ?? 0),
    cloud500: f(opts.cloud500 ?? 0),
    gh925: f(opts.gh925 ?? 760),
    gh850: f(opts.gh850 ?? 1460),
    gh750: f(opts.gh750 ?? 2470),
    gh700: f(opts.gh700 ?? 3010),
    gh600: f(opts.gh600 ?? 4200),
    gh500: f(opts.gh500 ?? 5570),
    windSpeedKmh: f(20),
    windGustsKmh: f(30),
    windDirectionDeg: f(270),
    temperatureC: f(-2),
    groundTempC: f(-2),
    precipMm: f(0),
    rainMm: f(0),
    freezingLevelM: f(1600),
    snowQuality: f(75),
    snowAgeHours: f(12),
    freshSnow24hCm: f(10),
    freshSnow72hCm: f(15),
  };
}

export function makeGrid(
  id: string,
  bbox: [number, number, number, number],
  opts: PointOpts | ((lng: number, lat: number) => PointOpts) = {},
  cols = 3,
  rows = 3
): WeatherGrid {
  const [w, s, e, n] = bbox;
  const points: WeatherGridPoint[] = [];
  for (let r = 0; r < rows; r++) {
    const lat = s + ((n - s) * r) / (rows - 1);
    for (let c = 0; c < cols; c++) {
      const lng = w + ((e - w) * c) / (cols - 1);
      points.push(makePoint(lng, lat, typeof opts === 'function' ? opts(lng, lat) : opts));
    }
  }
  return {
    id,
    bbox,
    cols,
    rows,
    times: ['2026-12-30T12:00'],
    points,
    fetchedAt: Date.now(),
    isCached: false,
  };
}

/** Clouds of a made-up forecast over the whole Alps. */
export function cloudsOf(opts: PointOpts | ((lng: number, lat: number) => PointOpts)): CloudField {
  const grid = makeGrid('clouds', ALPS_WEATHER_BBOX, opts, 14, 6);
  return new CloudForecastStore().getField(grid, grid.times[0]);
}

export function tileAt(lng: number, lat: number, z: number): { z: number; x: number; y: number } {
  const n = Math.pow(2, z);
  return { z, x: Math.floor(mercatorXfromLng(lng) * n), y: Math.floor(mercatorYfromLat(lat) * n) };
}

export const isRed = (rgba: Uint8ClampedArray, pixel: number): boolean =>
  rgba[pixel * 4] > rgba[pixel * 4 + 1];

/** Share of the ground with a cloud above it. */
export function coveredShare(field: CloudField, tile: Omit<CloudTileParams, 'field'>): number {
  const { rgba } = renderCloudTileRgba({ field, ...tile });
  let red = 0;
  for (let i = 0; i < rgba.length / 4; i++) if (isRed(rgba, i)) red++;
  return red / (rgba.length / 4);
}
