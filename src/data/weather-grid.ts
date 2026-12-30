import { ALPS_WEATHER_BBOX, formatLocalDate } from '../config/alps';
import {
  cloudOverlayToRgba,
  groundTempToRgba,
  precipitationToRgba,
  snowHeightToRgba,
  snowQualityToRgba,
  windSpeedToRgba,
  type Rgba,
} from '../config/scales';
import type {
  GeoJsonFeature,
  GeoJsonFeatureCollection,
  WeatherGrid,
  WeatherGridPoint,
  WeatherLayerId,
  WeatherPointSample,
  WorkerSnowGrid,
} from '../types';
import { isDeviceOnline } from '../platform/ios';
import {
  deleteKvRecord,
  getKvRecord,
  listKvByPrefix,
  putKvRecord,
} from './offline-store';
import { recordOpenMeteoCalls, weightedCalls } from './open-meteo-budget';
import { deriveSnowQualitySeries, snowQualityLabel } from './snow-quality';

const OPEN_METEO_URL = 'https://api.open-meteo.com/v1/forecast';
const WEATHER_CACHE_KEY = 'mt_weather_cache_v2';
const WEATHER_KV_BASE_KEY = 'weather:base:v2';
const WEATHER_KV_REFINED_PREFIX = 'weather:refined:';
const WEATHER_KV_PACK_PREFIX = 'weather:pack:';
const MAX_PASSIVE_REFINED_KV = 10;

function createTimeoutSignal(ms: number): { signal: AbortSignal; cleanup: () => void } {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return { signal: AbortSignal.timeout(ms), cleanup: () => {} };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, cleanup: () => clearTimeout(timer) };
}

const BASE_GRID_COLS = 9;
const BASE_GRID_ROWS = 6;
const REFINED_GRID_COLS = 8;
const REFINED_GRID_ROWS = 6;

const STD_ATMOS_HEIGHTS_M = [760, 1460, 2470, 3010, 4200, 5570] as const;

const HOURLY_VARS = [
  'temperature_2m',
  'soil_temperature_0cm',
  'precipitation',
  'rain',
  'snowfall',
  'snow_depth',
  'wind_speed_10m',
  'wind_gusts_10m',
  'wind_direction_10m',
  'cloud_cover',
  'cloud_cover_low',
  'cloud_cover_mid',
  'cloud_cover_high',
  'cloud_cover_925hPa',
  'cloud_cover_850hPa',
  'cloud_cover_750hPa',
  'cloud_cover_700hPa',
  'cloud_cover_600hPa',
  'cloud_cover_500hPa',
  'geopotential_height_925hPa',
  'geopotential_height_850hPa',
  'geopotential_height_750hPa',
  'geopotential_height_700hPa',
  'geopotential_height_600hPa',
  'geopotential_height_500hPa',
  'freezing_level_height',
].join(',');

interface OpenMeteoResponse {
  latitude: number;
  longitude: number;
  elevation?: number;
  hourly: {
    time: string[];
    temperature_2m?: Array<number | null>;
    soil_temperature_0cm?: Array<number | null>;
    precipitation?: Array<number | null>;
    rain?: Array<number | null>;
    snowfall?: Array<number | null>;
    snow_depth?: Array<number | null>;
    wind_speed_10m?: Array<number | null>;
    wind_gusts_10m?: Array<number | null>;
    wind_direction_10m?: Array<number | null>;
    cloud_cover?: Array<number | null>;
    cloud_cover_low?: Array<number | null>;
    cloud_cover_mid?: Array<number | null>;
    cloud_cover_high?: Array<number | null>;
    cloud_cover_925hPa?: Array<number | null>;
    cloud_cover_850hPa?: Array<number | null>;
    cloud_cover_750hPa?: Array<number | null>;
    cloud_cover_700hPa?: Array<number | null>;
    cloud_cover_600hPa?: Array<number | null>;
    cloud_cover_500hPa?: Array<number | null>;
    geopotential_height_925hPa?: Array<number | null>;
    geopotential_height_850hPa?: Array<number | null>;
    geopotential_height_750hPa?: Array<number | null>;
    geopotential_height_700hPa?: Array<number | null>;
    geopotential_height_600hPa?: Array<number | null>;
    geopotential_height_500hPa?: Array<number | null>;
    freezing_level_height?: Array<number | null>;
  };
}

interface SerializedGridPoint {
  lng: number;
  lat: number;
  el: number;
  sd: number[];
  sf: number[];
  ct: number[];
  cl: number[];
  cm: number[];
  ch: number[];
  c925: number[];
  c850: number[];
  c750: number[];
  c700: number[];
  c600: number[];
  c500: number[];
  g925: number[];
  g850: number[];
  g750: number[];
  g700: number[];
  g600: number[];
  g500: number[];
  ws: number[];
  wg: number[];
  wd: number[];
  t2: number[];
  gt: number[];
  pr: number[];
  rn: number[];
  fl: number[];
}

interface SerializedWeatherGrid {
  v: 1;
  id: string;
  bbox: [number, number, number, number];
  cols: number;
  rows: number;
  times: string[];
  fetchedAt: number;
  points: SerializedGridPoint[];
}

export interface RenderedWeatherOverlay {
  dataUrl: string;
  coordinates: [[number, number], [number, number], [number, number], [number, number]];
  snowLabels: GeoJsonFeatureCollection;
  windArrows: GeoJsonFeatureCollection;
}

function toFloat32(arr: Array<number | null> | undefined, length: number, scale = 1): Float32Array {
  const out = new Float32Array(length);
  if (!arr) return out;
  const n = Math.min(length, arr.length);
  for (let i = 0; i < n; i++) {
    const v = arr[i];
    out[i] = v === null || v === undefined || !Number.isFinite(v) ? 0 : v * scale;
  }
  return out;
}

function toFloat32WithFallback(
  primary: Array<number | null> | undefined,
  fallback: Float32Array,
  length: number
): Float32Array {
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const v = primary?.[i];
    if (v !== null && v !== undefined && Number.isFinite(v)) {
      out[i] = v;
    } else {
      out[i] = fallback[i] ?? 0;
    }
  }
  return out;
}

function normalizeGridPoint(
  raw: OpenMeteoResponse,
  fallbackLng: number,
  fallbackLat: number
): WeatherGridPoint {
  const h = raw.hourly;
  const times = h.time ?? [];
  const len = times.length;

  const snowDepthCm = toFloat32(h.snow_depth, len, 100); // Open-Meteo returns meters -> cm
  const snowfallCm = toFloat32(h.snowfall, len, 1); // Open-Meteo returns cm
  const precipMm = toFloat32(h.precipitation, len, 1);
  const rainMm = toFloat32(h.rain, len, 1);
  const temperatureC = toFloat32(h.temperature_2m, len, 1);
  const groundTempC = toFloat32WithFallback(h.soil_temperature_0cm, temperatureC, len);

  const derived = deriveSnowQualitySeries(snowDepthCm, snowfallCm, rainMm, temperatureC);

  return {
    lng: Number.isFinite(raw.longitude) ? raw.longitude : fallbackLng,
    lat: Number.isFinite(raw.latitude) ? raw.latitude : fallbackLat,
    elevation: Number.isFinite(raw.elevation) ? (raw.elevation as number) : 0,
    times,
    snowDepthCm,
    snowfallCm,
    cloudTotal: toFloat32(h.cloud_cover, len),
    cloudLow: toFloat32(h.cloud_cover_low, len),
    cloudMid: toFloat32(h.cloud_cover_mid, len),
    cloudHigh: toFloat32(h.cloud_cover_high, len),
    cloud925: toFloat32(h.cloud_cover_925hPa, len),
    cloud850: toFloat32(h.cloud_cover_850hPa, len),
    cloud750: toFloat32(h.cloud_cover_750hPa, len),
    cloud700: toFloat32(h.cloud_cover_700hPa, len),
    cloud600: toFloat32(h.cloud_cover_600hPa, len),
    cloud500: toFloat32(h.cloud_cover_500hPa, len),
    gh925: toFloat32(h.geopotential_height_925hPa, len),
    gh850: toFloat32(h.geopotential_height_850hPa, len),
    gh750: toFloat32(h.geopotential_height_750hPa, len),
    gh700: toFloat32(h.geopotential_height_700hPa, len),
    gh600: toFloat32(h.geopotential_height_600hPa, len),
    gh500: toFloat32(h.geopotential_height_500hPa, len),
    windSpeedKmh: toFloat32(h.wind_speed_10m, len),
    windGustsKmh: toFloat32(h.wind_gusts_10m, len),
    windDirectionDeg: toFloat32(h.wind_direction_10m, len),
    temperatureC,
    groundTempC,
    precipMm,
    rainMm,
    freezingLevelM: toFloat32(h.freezing_level_height, len),
    snowQuality: derived.snowQuality,
    snowAgeHours: derived.snowAgeHours,
    freshSnow24hCm: derived.freshSnow24hCm,
    freshSnow72hCm: derived.freshSnow72hCm,
  };
}

function buildCoords(
  bbox: [number, number, number, number],
  cols: number,
  rows: number
): Array<{ lat: number; lng: number }> {
  const [west, south, east, north] = bbox;
  const pts: Array<{ lat: number; lng: number }> = [];
  for (let r = 0; r < rows; r++) {
    const lat = rows > 1 ? south + ((north - south) * r) / (rows - 1) : (south + north) / 2;
    for (let c = 0; c < cols; c++) {
      const lng = cols > 1 ? west + ((east - west) * c) / (cols - 1) : (west + east) / 2;
      pts.push({
        lat: Number(lat.toFixed(4)),
        lng: Number(lng.toFixed(4)),
      });
    }
  }
  return pts;
}

function estimateCloudAltitudeCore(
  pt: WeatherGridPoint,
  hourIdx: number,
  minCloudTotal: number
): number | null {
  const maxLen = Math.max(pt.times.length, pt.cloudTotal.length);
  if (maxLen === 0) return null;
  const idx = Math.min(Math.max(0, hourIdx), maxLen - 1);

  const cloudTotal = pt.cloudTotal[idx] ?? 0;
  if (!Number.isFinite(cloudTotal) || cloudTotal < minCloudTotal) {
    return null;
  }

  const levelClouds = [
    pt.cloud925[idx] ?? 0,
    pt.cloud850[idx] ?? 0,
    pt.cloud750[idx] ?? 0,
    pt.cloud700[idx] ?? 0,
    pt.cloud600[idx] ?? 0,
    pt.cloud500[idx] ?? 0,
  ];

  const levelHeights = [
    pt.gh925[idx] ?? 0,
    pt.gh850[idx] ?? 0,
    pt.gh750[idx] ?? 0,
    pt.gh700[idx] ?? 0,
    pt.gh600[idx] ?? 0,
    pt.gh500[idx] ?? 0,
  ];

  const minAboveGroundM = Number.isFinite(pt.elevation) && pt.elevation > 0 ? pt.elevation - 150 : -Infinity;

  let aboveWeightSum = 0;
  let aboveWeightedAltSum = 0;
  let aboveBestCloud = 0;
  let aboveBestAlt = 0;

  let allWeightSum = 0;
  let allWeightedAltSum = 0;
  let allBestCloud = 0;
  let allBestAlt = 0;

  for (let i = 0; i < 6; i++) {
    const c = Number.isFinite(levelClouds[i]) ? Math.max(0, levelClouds[i]) : 0;
    const rawH = levelHeights[i];
    const h = Number.isFinite(rawH) && rawH > 0 ? rawH : STD_ATMOS_HEIGHTS_M[i];
    const isAboveGround = h >= minAboveGroundM;

    if (c >= 15) {
      allWeightSum += c;
      allWeightedAltSum += c * h;
      if (isAboveGround) {
        aboveWeightSum += c;
        aboveWeightedAltSum += c * h;
      }
    }
    if (c > allBestCloud) {
      allBestCloud = c;
      allBestAlt = h;
    }
    if (isAboveGround && c > aboveBestCloud) {
      aboveBestCloud = c;
      aboveBestAlt = h;
    }
  }

  if (aboveWeightSum > 0) {
    return aboveWeightedAltSum / aboveWeightSum;
  }
  if (aboveBestCloud > 0) {
    return aboveBestAlt;
  }
  if (allWeightSum > 0) {
    return allWeightedAltSum / allWeightSum;
  }
  if (allBestCloud > 0) {
    return allBestAlt;
  }

  // Fallback to low / mid / high cloud layers if pressure-level fields are all 0
  const low = Number.isFinite(pt.cloudLow[idx]) ? Math.max(0, pt.cloudLow[idx]) : 0;
  const mid = Number.isFinite(pt.cloudMid[idx]) ? Math.max(0, pt.cloudMid[idx]) : 0;
  const high = Number.isFinite(pt.cloudHigh[idx]) ? Math.max(0, pt.cloudHigh[idx]) : 0;
  const lmhSum = low + mid + high;
  if (lmhSum > 0) {
    return (low * 1400 + mid * 3600 + high * 6800) / lmhSum;
  }

  return 3000;
}

export const CLOUD_3D_MAX_ALT_M = 4000;

export interface CloudDeckBand {
  baseM: number; // meters ASL (250 .. 3750)
  topM: number; // meters ASL (baseM + 250 .. 4000)
  coveragePct: number; // 0 .. 100
  convectiveRatio: number; // 0 .. 1 (thickness / 2200)
}

export interface PointCloudProfile {
  totalPct: number;
  highCloudAbove4000Pct: number;
  lowMidCloudBelow4000Pct: number;
  decksBelow4000: CloudDeckBand[];
}

const LEVEL_HALF_THICKNESS_M = [320, 380, 420, 460, 420, 500] as const;

function buildCloudProfileFromLevels(
  totalRaw: number,
  lowRaw: number,
  midRaw: number,
  highRaw: number,
  levelClouds: readonly number[],
  levelHeights: readonly number[],
  elevationM: number
): PointCloudProfile {
  const clampPct = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : 0);
  const totalPct = clampPct(totalRaw);
  const lowPct = clampPct(lowRaw);
  const midPct = clampPct(midRaw);
  const highPct = clampPct(highRaw);

  let highCloudAbove4000Pct = highPct;
  const rawBands: Array<{ baseM: number; topM: number; coveragePct: number }> = [];

  for (let i = 0; i < 6; i++) {
    const c = clampPct(levelClouds[i] ?? 0);
    const rawH = levelHeights[i] ?? 0;
    const h = Number.isFinite(rawH) && rawH > 0 ? rawH : STD_ATMOS_HEIGHTS_M[i];

    if (h > CLOUD_3D_MAX_ALT_M) {
      if (c > highCloudAbove4000Pct) highCloudAbove4000Pct = c;
    } else if (c >= 12) {
      const half = LEVEL_HALF_THICKNESS_M[i];
      const baseM = Math.max(250, h - half);
      const topM = Math.min(CLOUD_3D_MAX_ALT_M, h + half);
      rawBands.push({ baseM, topM, coveragePct: c });
    }
  }

  if (totalPct < 10) {
    highCloudAbove4000Pct = Math.min(highCloudAbove4000Pct, totalPct);
  }

  // Filter out wholly underground pressure-level bands if at least one above-ground band exists
  let filteredBands = rawBands;
  if (Number.isFinite(elevationM) && elevationM > 0 && rawBands.length > 0) {
    const aboveGround = rawBands.filter((b) => b.topM > elevationM - 100);
    if (aboveGround.length > 0) {
      filteredBands = rawBands.filter((b) => b.topM >= elevationM - 150);
    }
  }

  // Fallback to low / mid / total when no pressure-level bands < 4000 m are >= 12%
  if (filteredBands.length === 0) {
    if (lowPct >= 12) {
      const lowBase = Math.max(450, Math.min(1200, Number.isFinite(elevationM) && elevationM > 0 ? elevationM : 900));
      filteredBands.push({ baseM: lowBase, topM: 2100, coveragePct: lowPct });
    }
    if (midPct >= 12) {
      filteredBands.push({ baseM: 2100, topM: 3850, coveragePct: midPct });
    }
    if (filteredBands.length === 0 && totalPct >= 12 && highCloudAbove4000Pct < 12) {
      filteredBands.push({ baseM: 1800, topM: 3200, coveragePct: totalPct });
    }
  }

  // Sort by baseM and merge overlapping or nearby intervals (gap <= 450 m)
  filteredBands.sort((a, b) => a.baseM - b.baseM);
  const merged: Array<{ baseM: number; topM: number; coveragePct: number }> = [];
  for (const band of filteredBands) {
    const prev = merged[merged.length - 1];
    if (prev && band.baseM <= prev.topM + 450) {
      prev.baseM = Math.min(prev.baseM, band.baseM);
      prev.topM = Math.max(prev.topM, band.topM);
      prev.coveragePct = Math.max(prev.coveragePct, band.coveragePct);
    } else {
      merged.push({ ...band });
    }
  }

  const decksBelow4000: CloudDeckBand[] = merged.map((b) => {
    const topM = Math.min(CLOUD_3D_MAX_ALT_M, Math.max(500, b.topM));
    const baseM = Math.max(250, Math.min(b.baseM, topM - 250));
    const thickness = Math.max(250, topM - baseM);
    return {
      baseM,
      topM,
      coveragePct: b.coveragePct,
      convectiveRatio: Math.min(1, thickness / 2200),
    };
  });

  const lowMidCloudBelow4000Pct = decksBelow4000.reduce((m, d) => Math.max(m, d.coveragePct), 0);

  return {
    totalPct,
    highCloudAbove4000Pct,
    lowMidCloudBelow4000Pct,
    decksBelow4000,
  };
}

/**
 * Classifies a grid point's vertical cloud profile into:
 * - High clouds above 4000 m ASL (draped red overlay)
 * - Cohesive vertical cloud decks between ground and 4000 m ASL (3D translucent grey cloud models)
 * - Clear sky (draped green overlay when no clouds exist at any height)
 */
export function analyzePointCloudProfile(
  pt: WeatherGridPoint,
  hourIdx: number
): PointCloudProfile {
  const maxLen = Math.max(pt.times.length, pt.cloudTotal.length);
  if (maxLen === 0) {
    return {
      totalPct: 0,
      highCloudAbove4000Pct: 0,
      lowMidCloudBelow4000Pct: 0,
      decksBelow4000: [],
    };
  }
  const idx = Math.min(Math.max(0, hourIdx), maxLen - 1);

  return buildCloudProfileFromLevels(
    pt.cloudTotal[idx] ?? 0,
    pt.cloudLow[idx] ?? 0,
    pt.cloudMid[idx] ?? 0,
    pt.cloudHigh[idx] ?? 0,
    [
      pt.cloud925[idx] ?? 0,
      pt.cloud850[idx] ?? 0,
      pt.cloud750[idx] ?? 0,
      pt.cloud700[idx] ?? 0,
      pt.cloud600[idx] ?? 0,
      pt.cloud500[idx] ?? 0,
    ],
    [
      pt.gh925[idx] ?? 0,
      pt.gh850[idx] ?? 0,
      pt.gh750[idx] ?? 0,
      pt.gh700[idx] ?? 0,
      pt.gh600[idx] ?? 0,
      pt.gh500[idx] ?? 0,
    ],
    pt.elevation
  );
}

/**
 * Bilinearly interpolates all vertical cloud fields at an arbitrary (lng, lat)
 * inside `grid` and analyzes the resulting cloud profile.
 */
export function sampleCloudProfileAt(
  grid: WeatherGrid,
  hourIdx: number,
  lng: number,
  lat: number
): PointCloudProfile {
  const [west, south, east, north] = grid.bbox;
  const u = east === west ? 0 : Math.max(0, Math.min(1, (lng - west) / (east - west)));
  const v = north === south ? 0 : Math.max(0, Math.min(1, (lat - south) / (north - south)));

  const x = u * (grid.cols - 1);
  const y = v * (grid.rows - 1);
  const c0 = Math.floor(x);
  const r0 = Math.floor(y);
  const c1 = Math.min(grid.cols - 1, c0 + 1);
  const r1 = Math.min(grid.rows - 1, r0 + 1);
  const fx = x - c0;
  const fy = y - r0;

  const p00 = grid.points[r0 * grid.cols + c0];
  const p10 = grid.points[r0 * grid.cols + c1];
  const p01 = grid.points[r1 * grid.cols + c0];
  const p11 = grid.points[r1 * grid.cols + c1];
  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;

  const bilerpArr = (getArr: (pt: WeatherGridPoint) => Float32Array): number => {
    const read = (pt: WeatherGridPoint) => {
      const arr = getArr(pt);
      return arr.length === 0 ? 0 : arr[clampIdx(hourIdx, arr.length)];
    };
    return read(p00) * w00 + read(p10) * w10 + read(p01) * w01 + read(p11) * w11;
  };

  const elevationM =
    p00.elevation * w00 + p10.elevation * w10 + p01.elevation * w01 + p11.elevation * w11;

  return buildCloudProfileFromLevels(
    bilerpArr((p) => p.cloudTotal),
    bilerpArr((p) => p.cloudLow),
    bilerpArr((p) => p.cloudMid),
    bilerpArr((p) => p.cloudHigh),
    [
      bilerpArr((p) => p.cloud925),
      bilerpArr((p) => p.cloud850),
      bilerpArr((p) => p.cloud750),
      bilerpArr((p) => p.cloud700),
      bilerpArr((p) => p.cloud600),
      bilerpArr((p) => p.cloud500),
    ],
    [
      bilerpArr((p) => p.gh925),
      bilerpArr((p) => p.gh850),
      bilerpArr((p) => p.gh750),
      bilerpArr((p) => p.gh700),
      bilerpArr((p) => p.gh600),
      bilerpArr((p) => p.gh500),
    ],
    elevationM
  );
}

/**
 * Estimates dominant cloud altitude (meters ASL) from Open-Meteo pressure-level cloud layers
 * (925, 850, 750, 700, 600, 500 hPa) and their geopotential heights.
 * Prefers pressure levels at or above terrain elevation when available.
 * Returns null if total cloud cover < 10%.
 */
export function estimateDominantCloudAltitudeM(
  pt: WeatherGridPoint,
  hourIdx: number
): number | null {
  return estimateCloudAltitudeCore(pt, hourIdx, 10);
}

/**
 * Lower-threshold (>= 5% cover) cloud altitude helper for smooth spatial interpolation
 * across clear-to-cloudy grid cell edges without sudden null cliffs.
 */
export function estimateCloudAltitudeForInterpolation(
  pt: WeatherGridPoint,
  hourIdx: number
): number | null {
  return estimateCloudAltitudeCore(pt, hourIdx, 5);
}

function clampIdx(hourIdx: number, len: number): number {
  if (len <= 0) return 0;
  return Math.min(len - 1, Math.max(0, hourIdx));
}

export function sampleField(
  grid: WeatherGrid,
  accessor: (pt: WeatherGridPoint) => Float32Array,
  hourIdx: number,
  lng: number,
  lat: number
): number {
  const [west, south, east, north] = grid.bbox;
  const u = east === west ? 0 : Math.max(0, Math.min(1, (lng - west) / (east - west)));
  const v = north === south ? 0 : Math.max(0, Math.min(1, (lat - south) / (north - south)));

  const x = u * (grid.cols - 1);
  const y = v * (grid.rows - 1);
  const c0 = Math.floor(x);
  const r0 = Math.floor(y);
  const c1 = Math.min(grid.cols - 1, c0 + 1);
  const r1 = Math.min(grid.rows - 1, r0 + 1);
  const fx = x - c0;
  const fy = y - r0;

  const val = (r: number, c: number) => {
    const arr = accessor(grid.points[r * grid.cols + c]);
    if (arr.length === 0) return 0;
    return arr[clampIdx(hourIdx, arr.length)];
  };

  const v00 = val(r0, c0);
  const v10 = val(r0, c1);
  const v01 = val(r1, c0);
  const v11 = val(r1, c1);

  return (
    v00 * (1 - fx) * (1 - fy) +
    v10 * fx * (1 - fy) +
    v01 * (1 - fx) * fy +
    v11 * fx * fy
  );
}

export function sampleCloudAltitude(
  grid: WeatherGrid,
  hourIdx: number,
  lng: number,
  lat: number
): { cloudPct: number; cloudAltM: number | null } {
  const cloudPct = sampleField(grid, (p) => p.cloudTotal, hourIdx, lng, lat);
  if (cloudPct < 5) {
    return { cloudPct, cloudAltM: null };
  }

  const [west, south, east, north] = grid.bbox;
  const u = east === west ? 0 : Math.max(0, Math.min(1, (lng - west) / (east - west)));
  const v = north === south ? 0 : Math.max(0, Math.min(1, (lat - south) / (north - south)));

  const x = u * (grid.cols - 1);
  const y = v * (grid.rows - 1);
  const c0 = Math.floor(x);
  const r0 = Math.floor(y);
  const c1 = Math.min(grid.cols - 1, c0 + 1);
  const r1 = Math.min(grid.rows - 1, r0 + 1);
  const fx = x - c0;
  const fy = y - r0;

  const corners: Array<{ pt: WeatherGridPoint; w: number }> = [
    { pt: grid.points[r0 * grid.cols + c0], w: (1 - fx) * (1 - fy) },
    { pt: grid.points[r0 * grid.cols + c1], w: fx * (1 - fy) },
    { pt: grid.points[r1 * grid.cols + c0], w: (1 - fx) * fy },
    { pt: grid.points[r1 * grid.cols + c1], w: fx * fy },
  ];

  let wSum = 0;
  let altSum = 0;
  for (const corner of corners) {
    const alt = estimateCloudAltitudeForInterpolation(corner.pt, hourIdx);
    const ptCloud =
      corner.pt.cloudTotal.length > 0
        ? corner.pt.cloudTotal[clampIdx(hourIdx, corner.pt.cloudTotal.length)]
        : 0;
    const coverWeight = Math.max(0, ptCloud - 5);
    if (alt !== null && Number.isFinite(alt) && coverWeight > 0) {
      const cw = corner.w * coverWeight;
      wSum += cw;
      altSum += cw * alt;
    }
  }

  return {
    cloudPct,
    cloudAltM: wSum > 0 ? altSum / wSum : null,
  };
}

function sampleAngleDeg(grid: WeatherGrid, hourIdx: number, lng: number, lat: number): number {
  const [west, south, east, north] = grid.bbox;
  const u = east === west ? 0 : Math.max(0, Math.min(1, (lng - west) / (east - west)));
  const v = north === south ? 0 : Math.max(0, Math.min(1, (lat - south) / (north - south)));

  const x = u * (grid.cols - 1);
  const y = v * (grid.rows - 1);
  const c0 = Math.floor(x);
  const r0 = Math.floor(y);
  const c1 = Math.min(grid.cols - 1, c0 + 1);
  const r1 = Math.min(grid.rows - 1, r0 + 1);
  const fx = x - c0;
  const fy = y - r0;

  const rad = Math.PI / 180;
  const cornerDeg = (r: number, c: number) => {
    const arr = grid.points[r * grid.cols + c].windDirectionDeg;
    if (arr.length === 0) return 0;
    return arr[clampIdx(hourIdx, arr.length)] * rad;
  };

  const d00 = cornerDeg(r0, c0);
  const d10 = cornerDeg(r0, c1);
  const d01 = cornerDeg(r1, c0);
  const d11 = cornerDeg(r1, c1);

  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;

  const sinAvg = Math.sin(d00) * w00 + Math.sin(d10) * w10 + Math.sin(d01) * w01 + Math.sin(d11) * w11;
  const cosAvg = Math.cos(d00) * w00 + Math.cos(d10) * w10 + Math.cos(d01) * w01 + Math.cos(d11) * w11;

  let deg = (Math.atan2(sinAvg, cosAvg) * 180) / Math.PI;
  if (deg < 0) deg += 360;
  return deg;
}

export function bboxContains(
  bbox: [number, number, number, number],
  lng: number,
  lat: number
): boolean {
  return lng >= bbox[0] && lng <= bbox[2] && lat >= bbox[1] && lat <= bbox[3];
}

export function bboxToImageCoords(
  bbox: [number, number, number, number]
): [[number, number], [number, number], [number, number], [number, number]] {
  const [w, s, e, n] = bbox;
  return [
    [w, n],
    [e, n],
    [e, s],
    [w, s],
  ];
}

export function getAvailableDatesFromTimes(
  times: string[],
  todayStr: string = formatLocalDate(new Date())
): string[] {
  const allDates = new Set<string>();
  const currentOrFuture = new Set<string>();

  for (const t of times) {
    if (t.length >= 10) {
      const d = t.slice(0, 10);
      allDates.add(d);
      if (d >= todayStr) {
        currentOrFuture.add(d);
      }
    }
  }

  const chosen = currentOrFuture.size > 0 ? currentOrFuture : allDates;
  return Array.from(chosen).sort();
}

export function findHourIndexInTimes(times: string[], dateStr: string, hour: number): number {
  if (times.length === 0) return 0;
  const clampedHour = Math.max(0, Math.min(23, Math.round(hour)));
  const hh = String(clampedHour).padStart(2, '0');
  const prefix = `${dateStr}T${hh}`;

  for (let i = 0; i < times.length; i++) {
    if (times[i].startsWith(prefix)) {
      return i;
    }
  }

  const targetMs = Date.parse(`${prefix}:00`);
  if (!Number.isFinite(targetMs)) return 0;

  let bestIdx = 0;
  let bestDiff = Infinity;
  for (let i = 0; i < times.length; i++) {
    const ms = Date.parse(times[i]);
    if (!Number.isFinite(ms)) continue;
    const diff = Math.abs(ms - targetMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function renderGridToDataUrl(
  grid: WeatherGrid,
  hourIdx: number,
  accessor: (pt: WeatherGridPoint) => Float32Array,
  colorFn: (val: number) => Rgba,
  width = 220,
  height = 140
): string {
  if (typeof document === 'undefined') return '';
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  const img = ctx.createImageData(width, height);
  const data = img.data;

  const values = new Float32Array(grid.cols * grid.rows);
  for (let i = 0; i < grid.points.length; i++) {
    const arr = accessor(grid.points[i]);
    values[i] = arr.length === 0 ? 0 : arr[clampIdx(hourIdx, arr.length)];
  }

  for (let py = 0; py < height; py++) {
    const v = 1 - py / (height - 1);
    const fyGrid = v * (grid.rows - 1);
    const r0 = Math.floor(fyGrid);
    const r1 = Math.min(grid.rows - 1, r0 + 1);
    const fy = fyGrid - r0;

    for (let px = 0; px < width; px++) {
      const u = px / (width - 1);
      const fxGrid = u * (grid.cols - 1);
      const c0 = Math.floor(fxGrid);
      const c1 = Math.min(grid.cols - 1, c0 + 1);
      const fx = fxGrid - c0;

      const v00 = values[r0 * grid.cols + c0];
      const v10 = values[r0 * grid.cols + c1];
      const v01 = values[r1 * grid.cols + c0];
      const v11 = values[r1 * grid.cols + c1];

      const interp =
        v00 * (1 - fx) * (1 - fy) +
        v10 * fx * (1 - fy) +
        v01 * (1 - fx) * fy +
        v11 * fx * fy;

      const [r, g, b, a] = colorFn(interp);
      const offset = (py * width + px) * 4;
      data[offset] = r;
      data[offset + 1] = g;
      data[offset + 2] = b;
      data[offset + 3] = a;
    }
  }

  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL('image/png');
}

function renderCloudOverlayToDataUrl(
  grid: WeatherGrid,
  hourIdx: number,
  width = 220,
  height = 140
): string {
  if (typeof document === 'undefined') return '';
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  const img = ctx.createImageData(width, height);
  const data = img.data;

  const count = grid.cols * grid.rows;
  const totalGrid = new Float32Array(count);
  const highGrid = new Float32Array(count);
  const lowMidGrid = new Float32Array(count);

  for (let i = 0; i < grid.points.length; i++) {
    const profile = analyzePointCloudProfile(grid.points[i], hourIdx);
    totalGrid[i] = profile.totalPct;
    highGrid[i] = profile.highCloudAbove4000Pct;
    lowMidGrid[i] = profile.lowMidCloudBelow4000Pct;
  }

  for (let py = 0; py < height; py++) {
    const v = 1 - py / (height - 1);
    const fyGrid = v * (grid.rows - 1);
    const r0 = Math.floor(fyGrid);
    const r1 = Math.min(grid.rows - 1, r0 + 1);
    const fy = fyGrid - r0;

    for (let px = 0; px < width; px++) {
      const u = px / (width - 1);
      const fxGrid = u * (grid.cols - 1);
      const c0 = Math.floor(fxGrid);
      const c1 = Math.min(grid.cols - 1, c0 + 1);
      const fx = fxGrid - c0;

      const i00 = r0 * grid.cols + c0;
      const i10 = r0 * grid.cols + c1;
      const i01 = r1 * grid.cols + c0;
      const i11 = r1 * grid.cols + c1;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const total =
        totalGrid[i00] * w00 +
        totalGrid[i10] * w10 +
        totalGrid[i01] * w01 +
        totalGrid[i11] * w11;
      const high =
        highGrid[i00] * w00 +
        highGrid[i10] * w10 +
        highGrid[i01] * w01 +
        highGrid[i11] * w11;
      const lowMid =
        lowMidGrid[i00] * w00 +
        lowMidGrid[i10] * w10 +
        lowMidGrid[i01] * w01 +
        lowMidGrid[i11] * w11;

      const rgba: Rgba = cloudOverlayToRgba(total, high, lowMid);
      const offset = (py * width + px) * 4;
      data[offset] = rgba[0];
      data[offset + 1] = rgba[1];
      data[offset + 2] = rgba[2];
      data[offset + 3] = rgba[3];
    }
  }

  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL('image/png');
}

function buildOverlayFeatures(
  grid: WeatherGrid,
  hourIdx: number
): {
  snowLabels: GeoJsonFeatureCollection;
  windArrows: GeoJsonFeatureCollection;
} {
  const snowFeatures: GeoJsonFeature[] = [];
  const windFeatures: GeoJsonFeature[] = [];

  for (const pt of grid.points) {
    const idx = clampIdx(hourIdx, Math.max(pt.times.length, pt.snowDepthCm.length));
    const snowCm = Math.round(pt.snowDepthCm[idx] ?? 0);
    const windSpeed = Math.round(pt.windSpeedKmh[idx] ?? 0);
    const windFromDeg = pt.windDirectionDeg[idx] ?? 0;
    // Meteorological wind direction is where wind comes FROM; arrow points WHERE wind blows TO
    const bearingTo = (windFromDeg + 180) % 360;

    if (snowCm >= 5) {
      snowFeatures.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [pt.lng, pt.lat] },
        properties: {
          label: `${snowCm} cm`,
          snowCm,
        },
      });
    }

    windFeatures.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [pt.lng, pt.lat] },
      properties: {
        speed: windSpeed,
        bearing: bearingTo,
        label: `${windSpeed}`,
      },
    });
  }

  return {
    snowLabels: { type: 'FeatureCollection', features: snowFeatures },
    windArrows: { type: 'FeatureCollection', features: windFeatures },
  };
}

export function computeGridViewportRange(
  grid: WeatherGrid,
  layer: WeatherLayerId,
  hourIdx: number,
  viewportBbox: [number, number, number, number],
  pinGroundAltM: number | null
): { min: number; max: number } | null {
  const west = Math.max(viewportBbox[0], grid.bbox[0]);
  const south = Math.max(viewportBbox[1], grid.bbox[1]);
  const east = Math.min(viewportBbox[2], grid.bbox[2]);
  const north = Math.min(viewportBbox[3], grid.bbox[3]);
  if (west > east || south > north) return null;

  const sampleCols = 16;
  const sampleRows = 12;
  let min = Infinity;
  let max = -Infinity;

  for (let r = 0; r < sampleRows; r++) {
    const lat = south + ((north - south) * r) / (sampleRows - 1);
    for (let c = 0; c < sampleCols; c++) {
      const lng = west + ((east - west) * c) / (sampleCols - 1);
      let val: number | null = null;

      switch (layer) {
        case 'cloud':
          if (pinGroundAltM === null) {
            val = sampleField(grid, (p) => p.cloudTotal, hourIdx, lng, lat);
          } else {
            const { cloudPct, cloudAltM } = sampleCloudAltitude(grid, hourIdx, lng, lat);
            if (cloudPct >= 10 && cloudAltM !== null) {
              val = cloudAltM - pinGroundAltM;
            }
          }
          break;
        case 'wind':
          val = sampleField(grid, (p) => p.windSpeedKmh, hourIdx, lng, lat);
          break;
        case 'temp':
          val = sampleField(grid, (p) => p.groundTempC, hourIdx, lng, lat);
          break;
        case 'precip':
          val = sampleField(grid, (p) => p.precipMm, hourIdx, lng, lat);
          break;
        case 'snow-height':
          val = sampleField(grid, (p) => p.snowDepthCm, hourIdx, lng, lat);
          break;
        case 'snow-quality':
          val = sampleField(grid, (p) => p.snowQuality, hourIdx, lng, lat);
          break;
      }

      if (val !== null && Number.isFinite(val)) {
        if (val < min) min = val;
        if (val > max) max = val;
      }
    }
  }

  if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
  return { min, max };
}

function roundArray(arr: Float32Array, decimals = 1): number[] {
  const factor = Math.pow(10, decimals);
  const out = new Array<number>(arr.length);
  for (let i = 0; i < arr.length; i++) {
    out[i] = Math.round(arr[i] * factor) / factor;
  }
  return out;
}

function serializeGrid(grid: WeatherGrid): SerializedWeatherGrid {
  return {
    v: 1,
    id: grid.id,
    bbox: grid.bbox,
    cols: grid.cols,
    rows: grid.rows,
    times: grid.times,
    fetchedAt: grid.fetchedAt,
    points: grid.points.map((p) => ({
      lng: p.lng,
      lat: p.lat,
      el: Math.round(p.elevation),
      sd: roundArray(p.snowDepthCm, 1),
      sf: roundArray(p.snowfallCm, 1),
      ct: roundArray(p.cloudTotal, 0),
      cl: roundArray(p.cloudLow, 0),
      cm: roundArray(p.cloudMid, 0),
      ch: roundArray(p.cloudHigh, 0),
      c925: roundArray(p.cloud925, 0),
      c850: roundArray(p.cloud850, 0),
      c750: roundArray(p.cloud750, 0),
      c700: roundArray(p.cloud700, 0),
      c600: roundArray(p.cloud600, 0),
      c500: roundArray(p.cloud500, 0),
      g925: roundArray(p.gh925, 0),
      g850: roundArray(p.gh850, 0),
      g750: roundArray(p.gh750, 0),
      g700: roundArray(p.gh700, 0),
      g600: roundArray(p.gh600, 0),
      g500: roundArray(p.gh500, 0),
      ws: roundArray(p.windSpeedKmh, 1),
      wg: roundArray(p.windGustsKmh, 1),
      wd: roundArray(p.windDirectionDeg, 0),
      t2: roundArray(p.temperatureC, 1),
      gt: roundArray(p.groundTempC, 1),
      pr: roundArray(p.precipMm, 1),
      rn: roundArray(p.rainMm, 1),
      fl: roundArray(p.freezingLevelM, 0),
    })),
  };
}

function deserializeGrid(raw: SerializedWeatherGrid): WeatherGrid | null {
  if (
    !raw ||
    raw.v !== 1 ||
    !Number.isInteger(raw.cols) ||
    raw.cols <= 1 ||
    !Number.isInteger(raw.rows) ||
    raw.rows <= 1 ||
    !Array.isArray(raw.bbox) ||
    raw.bbox.length !== 4 ||
    !Array.isArray(raw.times) ||
    raw.times.length === 0 ||
    !Array.isArray(raw.points) ||
    raw.points.length !== raw.cols * raw.rows
  ) {
    return null;
  }
  const points: WeatherGridPoint[] = raw.points.map((p) => {
    const snowDepthCm = Float32Array.from(p.sd ?? []);
    const snowfallCm = Float32Array.from(p.sf ?? []);
    const rainMm = Float32Array.from(p.rn ?? []);
    const temperatureC = Float32Array.from(p.t2 ?? []);
    const derived = deriveSnowQualitySeries(snowDepthCm, snowfallCm, rainMm, temperatureC);

    return {
      lng: p.lng,
      lat: p.lat,
      elevation: p.el ?? 0,
      times: raw.times,
      snowDepthCm,
      snowfallCm,
      cloudTotal: Float32Array.from(p.ct ?? []),
      cloudLow: Float32Array.from(p.cl ?? []),
      cloudMid: Float32Array.from(p.cm ?? []),
      cloudHigh: Float32Array.from(p.ch ?? []),
      cloud925: Float32Array.from(p.c925 ?? []),
      cloud850: Float32Array.from(p.c850 ?? []),
      cloud750: Float32Array.from(p.c750 ?? []),
      cloud700: Float32Array.from(p.c700 ?? []),
      cloud600: Float32Array.from(p.c600 ?? []),
      cloud500: Float32Array.from(p.c500 ?? []),
      gh925: Float32Array.from(p.g925 ?? []),
      gh850: Float32Array.from(p.g850 ?? []),
      gh750: Float32Array.from(p.g750 ?? []),
      gh700: Float32Array.from(p.g700 ?? []),
      gh600: Float32Array.from(p.g600 ?? []),
      gh500: Float32Array.from(p.g500 ?? []),
      windSpeedKmh: Float32Array.from(p.ws ?? []),
      windGustsKmh: Float32Array.from(p.wg ?? []),
      windDirectionDeg: Float32Array.from(p.wd ?? []),
      temperatureC,
      groundTempC: Float32Array.from(p.gt ?? p.t2 ?? []),
      precipMm: Float32Array.from(p.pr ?? []),
      rainMm,
      freezingLevelM: Float32Array.from(p.fl ?? []),
      snowQuality: derived.snowQuality,
      snowAgeHours: derived.snowAgeHours,
      freshSnow24hCm: derived.freshSnow24hCm,
      freshSnow72hCm: derived.freshSnow72hCm,
    };
  });

  return {
    id: raw.id,
    bbox: raw.bbox,
    cols: raw.cols,
    rows: raw.rows,
    times: raw.times,
    points,
    fetchedAt: raw.fetchedAt,
    isCached: true,
  };
}

function saveBaseGridCache(grid: WeatherGrid): void {
  const serialized = serializeGrid(grid);
  void putKvRecord(WEATHER_KV_BASE_KEY, serialized);
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(WEATHER_CACHE_KEY, JSON.stringify(serialized));
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

function loadBaseGridCacheSync(): WeatherGrid | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(WEATHER_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SerializedWeatherGrid;
    return deserializeGrid(parsed);
  } catch {
    return null;
  }
}

async function loadBaseGridCacheAsync(): Promise<WeatherGrid | null> {
  const kv = await getKvRecord<SerializedWeatherGrid>(WEATHER_KV_BASE_KEY);
  if (kv) {
    const grid = deserializeGrid(kv);
    if (grid) return grid;
  }
  return loadBaseGridCacheSync();
}

async function saveRefinedGridToKv(grid: WeatherGrid, packId?: string): Promise<void> {
  const serialized = serializeGrid(grid);
  if (packId) {
    await putKvRecord(`${WEATHER_KV_PACK_PREFIX}${packId}`, serialized);
    return;
  }

  await putKvRecord(`${WEATHER_KV_REFINED_PREFIX}${grid.id}`, serialized);
  try {
    const existing = await listKvByPrefix<SerializedWeatherGrid>(WEATHER_KV_REFINED_PREFIX);
    if (existing.length > MAX_PASSIVE_REFINED_KV) {
      existing.sort((a, b) => a.updatedAt - b.updatedAt);
      const dropCount = existing.length - MAX_PASSIVE_REFINED_KV;
      for (let i = 0; i < dropCount; i++) {
        await deleteKvRecord(existing[i].key);
      }
    }
  } catch {
    // Best-effort pruning
  }
}

function bboxOverlapArea(
  a: [number, number, number, number],
  b: [number, number, number, number]
): number {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  return w > 0 && h > 0 ? w * h : 0;
}

async function findCachedRefinedGridForBbox(
  bbox: [number, number, number, number]
): Promise<WeatherGrid | null> {
  const [packs, passive] = await Promise.all([
    listKvByPrefix<SerializedWeatherGrid>(WEATHER_KV_PACK_PREFIX),
    listKvByPrefix<SerializedWeatherGrid>(WEATHER_KV_REFINED_PREFIX),
  ]);
  const candidates = [...packs, ...passive];
  let best: { grid: WeatherGrid; score: number; fetchedAt: number } | null = null;
  const targetArea = Math.max(1e-6, (bbox[2] - bbox[0]) * (bbox[3] - bbox[1]));

  for (const item of candidates) {
    const grid = deserializeGrid(item.value);
    if (!grid) continue;
    const overlap = bboxOverlapArea(grid.bbox, bbox);
    if (overlap <= 0) continue;
    const score = overlap / targetArea;
    if (
      !best ||
      score > best.score + 0.05 ||
      (Math.abs(score - best.score) <= 0.05 && grid.fetchedAt > best.fetchedAt)
    ) {
      best = { grid, score, fetchedAt: grid.fetchedAt };
    }
  }

  return best ? best.grid : null;
}

function computeRefinedBbox(
  bbox: [number, number, number, number],
  zoom?: number
): [number, number, number, number] {
  const padW = ALPS_WEATHER_BBOX[0] - 0.5;
  const padS = ALPS_WEATHER_BBOX[1] - 0.5;
  const padE = ALPS_WEATHER_BBOX[2] + 0.5;
  const padN = ALPS_WEATHER_BBOX[3] + 0.5;

  const vw = Math.max(0.01, bbox[2] - bbox[0]);
  const vh = Math.max(0.01, bbox[3] - bbox[1]);
  const cx = Math.max(padW, Math.min(padE, (bbox[0] + bbox[2]) * 0.5));
  const cy = Math.max(padS, Math.min(padN, (bbox[1] + bbox[3]) * 0.5));

  const z = zoom ?? 12;
  const minSpanLng = z >= 12 ? 0.18 : 0.28;
  const minSpanLat = z >= 12 ? 0.14 : 0.22;
  const spanLng = Math.min(2.6, Math.max(minSpanLng, vw * 1.65));
  const spanLat = Math.min(1.9, Math.max(minSpanLat, vh * 1.65));

  const q = (n: number) => Math.round(n * 20) / 20;
  let w = Math.max(padW, q(cx - spanLng * 0.5));
  let e = Math.min(padE, q(cx + spanLng * 0.5));
  let s = Math.max(padS, q(cy - spanLat * 0.5));
  let n = Math.min(padN, q(cy + spanLat * 0.5));

  if (e - w < minSpanLng * 0.5) {
    w = Math.max(padW, q(cx - minSpanLng * 0.5));
    e = Math.min(padE, q(w + minSpanLng));
  }
  if (n - s < minSpanLat * 0.5) {
    s = Math.max(padS, q(cy - minSpanLat * 0.5));
    n = Math.min(padN, q(s + minSpanLat));
  }

  return [
    Number(w.toFixed(4)),
    Number(s.toFixed(4)),
    Number(e.toFixed(4)),
    Number(n.toFixed(4)),
  ];
}

function gridCoversViewportAtResolution(
  grid: WeatherGrid,
  bbox: [number, number, number, number],
  zoom: number,
  online: boolean
): boolean {
  if (online && !grid.isCached && Date.now() - grid.fetchedAt >= 10 * 60 * 1000) {
    return false;
  }
  const [vw, vs, ve, vn] = bbox;
  const [rw, rs, re, rn] = grid.bbox;
  const rwSpan = re - rw;
  const rhSpan = rn - rs;
  const marginX = Math.min(0.025, rwSpan * 0.12);
  const marginY = Math.min(0.02, rhSpan * 0.12);

  if (vw < rw + marginX || ve > re - marginX || vs < rs + marginY || vn > rn - marginY) {
    return false;
  }

  const maxAllowedSpanLng = Math.max((ve - vw) * 3.8, zoom >= 12 ? 0.28 : 0.45);
  if (rwSpan > maxAllowedSpanLng) {
    return false;
  }

  return true;
}

export class WeatherService {
  private baseGrid: WeatherGrid | null = null;
  private refinedGrid: WeatherGrid | null = null;
  private basePromise: Promise<WeatherGrid> | null = null;
  private refinedCache = new Map<string, WeatherGrid>();
  private refinedInflight = new Map<string, Promise<WeatherGrid>>();
  private pointCache = new Map<string, WeatherPointSample[]>();
  private rateLimitedUntil = 0;

  getTimes(): string[] {
    return this.baseGrid?.times ?? this.refinedGrid?.times ?? [];
  }

  getAvailableDates(todayStr?: string): string[] {
    return getAvailableDatesFromTimes(this.getTimes(), todayStr);
  }

  findHourIndex(dateStr: string, hour: number): number {
    return findHourIndexInTimes(this.getTimes(), dateStr, hour);
  }

  needsRefinedGrid(bbox: [number, number, number, number], zoom: number): boolean {
    if (zoom < 9) return false;
    if (bboxOverlapArea(bbox, ALPS_WEATHER_BBOX) <= 0) return false;
    if (this.refinedGrid && gridCoversViewportAtResolution(this.refinedGrid, bbox, zoom, isDeviceOnline())) {
      return false;
    }
    return true;
  }

  async ensureBaseGrid(forceRefresh = false): Promise<WeatherGrid> {
    const online = isDeviceOnline();
    if (!forceRefresh && this.baseGrid && (!online || !this.baseGrid.isCached)) {
      return this.baseGrid;
    }
    if (!forceRefresh && this.basePromise) return this.basePromise;

    if (!online) {
      const cached = await loadBaseGridCacheAsync();
      if (cached) {
        cached.isCached = true;
        this.baseGrid = cached;
        return cached;
      }
      throw new Error('Offline and no cached weather forecast available');
    }

    const promise = this.fetchGrid('alps-base', ALPS_WEATHER_BBOX, BASE_GRID_COLS, BASE_GRID_ROWS)
      .then((grid) => {
        this.baseGrid = grid;
        saveBaseGridCache(grid);
        return grid;
      })
      .catch(async (err) => {
        const cached = await loadBaseGridCacheAsync();
        if (cached) {
          cached.isCached = true;
          this.baseGrid = cached;
          return cached;
        }
        throw err;
      })
      .finally(() => {
        if (this.basePromise === promise) {
          this.basePromise = null;
        }
      });

    this.basePromise = promise;
    return promise;
  }

  async fetchRefinedGrid(
    bbox: [number, number, number, number],
    zoom?: number,
    opts?: { forceRefresh?: boolean; packId?: string }
  ): Promise<WeatherGrid> {
    if (zoom !== undefined && zoom < 9 && !opts?.packId) {
      return this.ensureBaseGrid(opts?.forceRefresh);
    }

    const online = isDeviceOnline();
    const effectiveZoom = zoom ?? 12;

    if (!opts?.forceRefresh && !opts?.packId) {
      if (this.refinedGrid && gridCoversViewportAtResolution(this.refinedGrid, bbox, effectiveZoom, online)) {
        return this.refinedGrid;
      }
      for (const cached of this.refinedCache.values()) {
        if (!cached.isCached && gridCoversViewportAtResolution(cached, bbox, effectiveZoom, online)) {
          this.refinedGrid = cached;
          return cached;
        }
      }
    }

    const targetBbox = computeRefinedBbox(bbox, zoom);
    const key = targetBbox.join(',');

    const existing = this.refinedCache.get(key);
    if (
      !opts?.forceRefresh &&
      !opts?.packId &&
      existing &&
      !existing.isCached &&
      Date.now() - existing.fetchedAt < 10 * 60 * 1000
    ) {
      this.refinedGrid = existing;
      return existing;
    }

    if (!opts?.forceRefresh && !opts?.packId) {
      const inflight = this.refinedInflight.get(key);
      if (inflight) return inflight;
    }

    if (online && Date.now() >= this.rateLimitedUntil) {
      const req = this.fetchGrid(key, targetBbox, REFINED_GRID_COLS, REFINED_GRID_ROWS)
        .then((grid) => {
          if (this.refinedCache.size >= 16) {
            const oldest = this.refinedCache.keys().next().value;
            if (oldest) this.refinedCache.delete(oldest);
          }
          this.refinedCache.set(key, grid);
          this.refinedGrid = grid;
          void saveRefinedGridToKv(grid, opts?.packId);
          return grid;
        })
        .finally(() => {
          if (this.refinedInflight.get(key) === req) {
            this.refinedInflight.delete(key);
          }
        });

      this.refinedInflight.set(key, req);
      try {
        return await req;
      } catch (err) {
        if (err instanceof Error && err.message.includes('HTTP 429')) {
          this.rateLimitedUntil = Date.now() + 60_000;
        }
        // Fall through to cached refined grid / base grid
      }
    }

    const cachedRefined = await findCachedRefinedGridForBbox(targetBbox);
    if (cachedRefined) {
      cachedRefined.isCached = true;
      this.refinedCache.set(key, cachedRefined);
      this.refinedGrid = cachedRefined;
      return cachedRefined;
    }

    return this.ensureBaseGrid();
  }

  async prefetchAreaWeather(
    bbox: [number, number, number, number],
    packId: string
  ): Promise<boolean> {
    let ok = false;
    try {
      const base = await this.ensureBaseGrid(true);
      if (!base.isCached) ok = true;
    } catch {
      // Ignore base weather prefetch failure
    }
    try {
      const refined = await this.fetchRefinedGrid(bbox, 11, { forceRefresh: true, packId });
      if (!refined.isCached) ok = true;
      else if (refined.id !== 'alps-base') ok = true;
    } catch {
      // Ignore refined weather prefetch failure
    }
    return ok;
  }

  getBaseGrid(): WeatherGrid | null {
    return this.baseGrid;
  }

  getRefinedGrid(): WeatherGrid | null {
    return this.refinedGrid;
  }

  getActiveGrid(): WeatherGrid | null {
    return this.refinedGrid ?? this.baseGrid;
  }

  private selectGridForViewport(
    viewportBbox?: [number, number, number, number]
  ): WeatherGrid | null {
    if (!viewportBbox) return this.getActiveGrid();
    if (this.refinedGrid) {
      const [vw, vs, ve, vn] = viewportBbox;
      const [rw, rs, re, rn] = this.refinedGrid.bbox;
      const cx = (vw + ve) * 0.5;
      const cy = (vs + vn) * 0.5;
      const centerInside = cx >= rw && cx <= re && cy >= rs && cy <= rn;
      const iw = Math.max(0, Math.min(ve, re) - Math.max(vw, rw));
      const ih = Math.max(0, Math.min(vn, rn) - Math.max(vs, rs));
      const viewArea = Math.max(1e-9, (ve - vw) * (vn - vs));
      const coverage = (iw * ih) / viewArea;
      if (centerInside && coverage >= 0.6) {
        return this.refinedGrid;
      }
    }
    return this.baseGrid ?? this.refinedGrid;
  }

  getOverlayVectors(
    hourIdx: number,
    viewportBbox?: [number, number, number, number]
  ): {
    snowLabels: GeoJsonFeatureCollection;
    windArrows: GeoJsonFeatureCollection;
  } {
    const grid = this.selectGridForViewport(viewportBbox);
    if (!grid) {
      return {
        snowLabels: { type: 'FeatureCollection', features: [] },
        windArrows: { type: 'FeatureCollection', features: [] },
      };
    }
    return buildOverlayFeatures(grid, hourIdx);
  }

  getWorkerSnowGrid(hourIdx: number): WorkerSnowGrid | null {
    const grid = this.getActiveGrid();
    if (!grid) return null;

    const snowDepthCm = new Float32Array(grid.cols * grid.rows);
    for (let i = 0; i < grid.points.length; i++) {
      const arr = grid.points[i].snowDepthCm;
      snowDepthCm[i] = arr.length === 0 ? 0 : arr[clampIdx(hourIdx, arr.length)];
    }

    return {
      bbox: [grid.bbox[0], grid.bbox[1], grid.bbox[2], grid.bbox[3]],
      cols: grid.cols,
      rows: grid.rows,
      snowDepthCm,
    };
  }

  private async fetchGrid(
    id: string,
    bbox: [number, number, number, number],
    cols: number,
    rows: number
  ): Promise<WeatherGrid> {
    const coords = buildCoords(bbox, cols, rows);
    const lats = coords.map((p) => p.lat).join(',');
    const lngs = coords.map((p) => p.lng).join(',');

    const url = `${OPEN_METEO_URL}?latitude=${lats}&longitude=${lngs}&hourly=${HOURLY_VARS}&past_days=3&forecast_days=5&timezone=auto`;
    recordOpenMeteoCalls(weightedCalls(coords.length, HOURLY_VARS.split(',').length));
    const timeout = createTimeoutSignal(9000);
    let json: unknown;
    try {
      const res = await fetch(url, { signal: timeout.signal });
      if (!res.ok) {
        throw new Error(`Open-Meteo HTTP ${res.status}`);
      }
      json = await res.json();
    } finally {
      timeout.cleanup();
    }
    const list: OpenMeteoResponse[] = Array.isArray(json) ? json : [json];
    const points = list.map((raw, i) => normalizeGridPoint(raw, coords[i].lng, coords[i].lat));

    return {
      id,
      bbox,
      cols,
      rows,
      times: points[0]?.times ?? [],
      points,
      fetchedAt: Date.now(),
      isCached: false,
    };
  }

  renderLayer(
    layer: WeatherLayerId,
    hourIdx: number,
    gridOverride?: WeatherGrid | null
  ): RenderedWeatherOverlay | null {
    const grid = gridOverride ?? this.getActiveGrid();
    if (!grid) return null;

    let dataUrl = '';
    switch (layer) {
      case 'cloud':
        dataUrl = renderCloudOverlayToDataUrl(grid, hourIdx);
        break;
      case 'wind':
        dataUrl = renderGridToDataUrl(grid, hourIdx, (p) => p.windSpeedKmh, windSpeedToRgba);
        break;
      case 'temp':
        dataUrl = renderGridToDataUrl(grid, hourIdx, (p) => p.groundTempC, groundTempToRgba);
        break;
      case 'precip':
        dataUrl = renderGridToDataUrl(grid, hourIdx, (p) => p.precipMm, precipitationToRgba);
        break;
      case 'snow-height':
        dataUrl = renderGridToDataUrl(grid, hourIdx, (p) => p.snowDepthCm, snowHeightToRgba);
        break;
      case 'snow-quality':
        dataUrl = renderGridToDataUrl(grid, hourIdx, (p) => p.snowQuality, snowQualityToRgba);
        break;
    }

    const { snowLabels, windArrows } = buildOverlayFeatures(grid, hourIdx);
    return {
      dataUrl,
      coordinates: bboxToImageCoords(grid.bbox),
      snowLabels,
      windArrows,
    };
  }

  computeViewportRange(
    layer: WeatherLayerId,
    hourIdx: number,
    viewportBbox: [number, number, number, number],
    pinGroundAltM: number | null,
    gridOverride?: WeatherGrid | null
  ): { min: number; max: number } | null {
    const grid = gridOverride ?? this.selectGridForViewport(viewportBbox);
    if (!grid) return null;
    return computeGridViewportRange(grid, layer, hourIdx, viewportBbox, pinGroundAltM);
  }

  sampleFromGrid(
    lng: number,
    lat: number,
    hourIdx: number,
    pinGroundAltM: number | null = null
  ): WeatherPointSample | null {
    const grid =
      this.refinedGrid && bboxContains(this.refinedGrid.bbox, lng, lat)
        ? this.refinedGrid
        : this.baseGrid && bboxContains(this.baseGrid.bbox, lng, lat)
          ? this.baseGrid
          : null;

    if (!grid) return null;
    const idx = clampIdx(hourIdx, grid.times.length);
    const { cloudPct, cloudAltM } = sampleCloudAltitude(grid, idx, lng, lat);
    const snowQuality = sampleField(grid, (p) => p.snowQuality, idx, lng, lat);

    return {
      time: grid.times[idx] ?? '',
      snowDepthCm: sampleField(grid, (p) => p.snowDepthCm, idx, lng, lat),
      snowfallCm: sampleField(grid, (p) => p.snowfallCm, idx, lng, lat),
      cloudTotal: cloudPct,
      cloudLow: sampleField(grid, (p) => p.cloudLow, idx, lng, lat),
      cloudMid: sampleField(grid, (p) => p.cloudMid, idx, lng, lat),
      cloudHigh: sampleField(grid, (p) => p.cloudHigh, idx, lng, lat),
      cloudAltitudeM: cloudAltM,
      cloudOffsetFromPinM:
        cloudAltM !== null && pinGroundAltM !== null ? cloudAltM - pinGroundAltM : null,
      windSpeedKmh: sampleField(grid, (p) => p.windSpeedKmh, idx, lng, lat),
      windGustsKmh: sampleField(grid, (p) => p.windGustsKmh, idx, lng, lat),
      windDirectionDeg: sampleAngleDeg(grid, idx, lng, lat),
      temperatureC: sampleField(grid, (p) => p.temperatureC, idx, lng, lat),
      groundTempC: sampleField(grid, (p) => p.groundTempC, idx, lng, lat),
      precipMm: sampleField(grid, (p) => p.precipMm, idx, lng, lat),
      rainMm: sampleField(grid, (p) => p.rainMm, idx, lng, lat),
      freezingLevelM: sampleField(grid, (p) => p.freezingLevelM, idx, lng, lat),
      snowQuality,
      snowAgeHours: sampleField(grid, (p) => p.snowAgeHours, idx, lng, lat),
      freshSnow24hCm: sampleField(grid, (p) => p.freshSnow24hCm, idx, lng, lat),
      freshSnow72hCm: sampleField(grid, (p) => p.freshSnow72hCm, idx, lng, lat),
      snowQualityLabel: snowQualityLabel(snowQuality),
      source: grid.isCached ? 'cache' : 'grid',
    };
  }

  async fetchPointWeather(
    lng: number,
    lat: number,
    hourIdx: number,
    pinGroundAltM: number | null = null
  ): Promise<WeatherPointSample> {
    // ~10 m: rounding further would reuse a valley forecast for the summit above it
    const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
    let series = this.pointCache.get(key);

    if (!series) {
      if (!isDeviceOnline()) {
        const fallback = this.sampleFromGrid(lng, lat, hourIdx, pinGroundAltM);
        if (fallback) return fallback;
        throw new Error('Offline and no cached point weather available');
      }
      const timeout = createTimeoutSignal(9000);
      try {
        const url = `${OPEN_METEO_URL}?latitude=${lat.toFixed(4)}&longitude=${lng.toFixed(4)}&hourly=${HOURLY_VARS}&past_days=3&forecast_days=5&timezone=auto`;
        const res = await fetch(url, { signal: timeout.signal });
        if (!res.ok) {
          throw new Error(`Open-Meteo point HTTP ${res.status}`);
        }
        const raw = (await res.json()) as OpenMeteoResponse;
        const pt = normalizeGridPoint(raw, lng, lat);
        series = pt.times.map((time, i) => {
          const cloudAltitudeM = estimateDominantCloudAltitudeM(pt, i);
          const sq = pt.snowQuality[i] ?? 0;
          return {
            time,
            snowDepthCm: pt.snowDepthCm[i] ?? 0,
            snowfallCm: pt.snowfallCm[i] ?? 0,
            cloudTotal: pt.cloudTotal[i] ?? 0,
            cloudLow: pt.cloudLow[i] ?? 0,
            cloudMid: pt.cloudMid[i] ?? 0,
            cloudHigh: pt.cloudHigh[i] ?? 0,
            cloudAltitudeM,
            cloudOffsetFromPinM: null,
            windSpeedKmh: pt.windSpeedKmh[i] ?? 0,
            windGustsKmh: pt.windGustsKmh[i] ?? 0,
            windDirectionDeg: pt.windDirectionDeg[i] ?? 0,
            temperatureC: pt.temperatureC[i] ?? 0,
            groundTempC: pt.groundTempC[i] ?? 0,
            precipMm: pt.precipMm[i] ?? 0,
            rainMm: pt.rainMm[i] ?? 0,
            freezingLevelM: pt.freezingLevelM[i] ?? 0,
            snowQuality: sq,
            snowAgeHours: pt.snowAgeHours[i] ?? 0,
            freshSnow24hCm: pt.freshSnow24hCm[i] ?? 0,
            freshSnow72hCm: pt.freshSnow72hCm[i] ?? 0,
            snowQualityLabel: snowQualityLabel(sq),
            source: 'point' as const,
          };
        });
        this.pointCache.set(key, series);
      } catch (err) {
        const fallback = this.sampleFromGrid(lng, lat, hourIdx, pinGroundAltM);
        if (fallback) return fallback;
        throw err;
      } finally {
        timeout.cleanup();
      }
    }

    const idx = clampIdx(hourIdx, series.length);
    const base = series[idx];
    return {
      ...base,
      cloudOffsetFromPinM:
        base.cloudAltitudeM !== null && pinGroundAltM !== null
          ? base.cloudAltitudeM - pinGroundAltM
          : null,
    };
  }
}
