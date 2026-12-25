import { ALPS_WEATHER_BBOX } from '../config/alps';
import {
  cloudCoverToRgba,
  snowHeightToRgba,
  windSpeedToRgba,
  type Rgba,
} from '../config/scales';
import type {
  CloudAltitude,
  GeoJsonFeature,
  GeoJsonFeatureCollection,
  WeatherGrid,
  WeatherGridPoint,
  WeatherPointSample,
} from '../types';

const OPEN_METEO_URL = 'https://api.open-meteo.com/v1/forecast';
const HOURLY_VARS = [
  'snow_depth',
  'cloud_cover',
  'cloud_cover_low',
  'cloud_cover_mid',
  'cloud_cover_high',
  'wind_speed_10m',
  'wind_gusts_10m',
  'wind_direction_10m',
  'temperature_2m',
  'freezing_level_height',
].join(',');

interface OpenMeteoResponse {
  latitude: number;
  longitude: number;
  elevation?: number;
  hourly: {
    time: string[];
    snow_depth?: Array<number | null>;
    cloud_cover?: Array<number | null>;
    cloud_cover_low?: Array<number | null>;
    cloud_cover_mid?: Array<number | null>;
    cloud_cover_high?: Array<number | null>;
    wind_speed_10m?: Array<number | null>;
    wind_gusts_10m?: Array<number | null>;
    wind_direction_10m?: Array<number | null>;
    temperature_2m?: Array<number | null>;
    freezing_level_height?: Array<number | null>;
  };
}

export interface RenderedWeatherOverlay {
  dataUrl: string;
  coordinates: [[number, number], [number, number], [number, number], [number, number]];
  snowLabels: GeoJsonFeatureCollection;
  windArrows: GeoJsonFeatureCollection;
}

function toFloat32(arr: Array<number | null> | undefined, scale = 1): Float32Array {
  if (!arr) return new Float32Array(0);
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    out[i] = v === null || v === undefined || !Number.isFinite(v) ? 0 : v * scale;
  }
  return out;
}

function normalizeGridPoint(raw: OpenMeteoResponse, fallbackLng: number, fallbackLat: number): WeatherGridPoint {
  const h = raw.hourly;
  return {
    lng: Number.isFinite(raw.longitude) ? raw.longitude : fallbackLng,
    lat: Number.isFinite(raw.latitude) ? raw.latitude : fallbackLat,
    elevation: Number.isFinite(raw.elevation) ? (raw.elevation as number) : 0,
    times: h.time ?? [],
    snowDepthCm: toFloat32(h.snow_depth, 100), // Open-Meteo returns meters -> cm
    cloudTotal: toFloat32(h.cloud_cover),
    cloudLow: toFloat32(h.cloud_cover_low),
    cloudMid: toFloat32(h.cloud_cover_mid),
    cloudHigh: toFloat32(h.cloud_cover_high),
    windSpeedKmh: toFloat32(h.wind_speed_10m),
    windGustsKmh: toFloat32(h.wind_gusts_10m),
    windDirectionDeg: toFloat32(h.wind_direction_10m),
    temperatureC: toFloat32(h.temperature_2m),
    freezingLevelM: toFloat32(h.freezing_level_height),
  };
}

function buildCoords(bbox: [number, number, number, number], cols: number, rows: number): Array<{ lat: number; lng: number }> {
  const [west, south, east, north] = bbox;
  const pts: Array<{ lat: number; lng: number }> = [];
  for (let r = 0; r < rows; r++) {
    const lat = south + ((north - south) * r) / (rows - 1);
    for (let c = 0; c < cols; c++) {
      const lng = west + ((east - west) * c) / (cols - 1);
      pts.push({
        lat: Number(lat.toFixed(4)),
        lng: Number(lng.toFixed(4)),
      });
    }
  }
  return pts;
}

function sampleField(
  grid: WeatherGrid,
  accessor: (pt: WeatherGridPoint) => Float32Array,
  hourIdx: number,
  lng: number,
  lat: number
): number {
  const [west, south, east, north] = grid.bbox;
  const u = Math.max(0, Math.min(1, (lng - west) / (east - west)));
  const v = Math.max(0, Math.min(1, (lat - south) / (north - south)));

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
    return arr[Math.min(arr.length - 1, Math.max(0, hourIdx))];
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

function sampleAngleDeg(grid: WeatherGrid, hourIdx: number, lng: number, lat: number): number {
  const rad = Math.PI / 180;
  const sinAvg = sampleField(
    grid,
    (p) => Float32Array.from(p.windDirectionDeg, (d) => Math.sin(d * rad)),
    hourIdx,
    lng,
    lat
  );
  const cosAvg = sampleField(
    grid,
    (p) => Float32Array.from(p.windDirectionDeg, (d) => Math.cos(d * rad)),
    hourIdx,
    lng,
    lat
  );
  let deg = (Math.atan2(sinAvg, cosAvg) * 180) / Math.PI;
  if (deg < 0) deg += 360;
  return deg;
}

function getCloudAccessor(altitude: CloudAltitude): (pt: WeatherGridPoint) => Float32Array {
  switch (altitude) {
    case 'low':
      return (p) => p.cloudLow;
    case 'mid':
      return (p) => p.cloudMid;
    case 'high':
      return (p) => p.cloudHigh;
    default:
      return (p) => p.cloudTotal;
  }
}

export function bboxContains(bbox: [number, number, number, number], lng: number, lat: number): boolean {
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

function renderGridToDataUrl(
  grid: WeatherGrid,
  hourIdx: number,
  accessor: (pt: WeatherGridPoint) => Float32Array,
  colorFn: (val: number) => Rgba,
  width = 220,
  height = 140
): string {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  const img = ctx.createImageData(width, height);
  const data = img.data;

  // Pre-extract current hour scalar grid for fast inner-loop interpolation
  const values = new Float32Array(grid.cols * grid.rows);
  for (let i = 0; i < grid.points.length; i++) {
    const arr = accessor(grid.points[i]);
    values[i] = arr.length === 0 ? 0 : arr[Math.min(arr.length - 1, Math.max(0, hourIdx))];
  }

  for (let py = 0; py < height; py++) {
    // Canvas y=0 is north (row max)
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

function buildOverlayFeatures(grid: WeatherGrid, hourIdx: number): {
  snowLabels: GeoJsonFeatureCollection;
  windArrows: GeoJsonFeatureCollection;
} {
  const snowFeatures: GeoJsonFeature[] = [];
  const windFeatures: GeoJsonFeature[] = [];

  for (const pt of grid.points) {
    const idx = Math.min(Math.max(0, hourIdx), Math.max(0, pt.times.length - 1));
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

export class WeatherService {
  private baseGrid: WeatherGrid | null = null;
  private refinedGrid: WeatherGrid | null = null;
  private basePromise: Promise<WeatherGrid> | null = null;
  private refinedCache = new Map<string, WeatherGrid>();
  private pointCache = new Map<string, WeatherPointSample[]>();

  getTimes(): string[] {
    return this.baseGrid?.times ?? this.refinedGrid?.times ?? [];
  }

  async ensureBaseGrid(): Promise<WeatherGrid> {
    if (this.baseGrid) return this.baseGrid;
    if (this.basePromise) return this.basePromise;

    this.basePromise = this.fetchGrid('alps-base', ALPS_WEATHER_BBOX, 9, 5)
      .then((grid) => {
        this.baseGrid = grid;
        return grid;
      })
      .finally(() => {
        this.basePromise = null;
      });

    return this.basePromise;
  }

  async fetchRefinedGrid(bbox: [number, number, number, number]): Promise<WeatherGrid> {
    const q = (n: number) => Math.round(n * 10) / 10;
    const clamped: [number, number, number, number] = [
      Math.max(ALPS_WEATHER_BBOX[0] - 0.5, q(bbox[0])),
      Math.max(ALPS_WEATHER_BBOX[1] - 0.5, q(bbox[1])),
      Math.min(ALPS_WEATHER_BBOX[2] + 0.5, q(bbox[2])),
      Math.min(ALPS_WEATHER_BBOX[3] + 0.5, q(bbox[3])),
    ];

    if (clamped[2] - clamped[0] < 0.08 || clamped[3] - clamped[1] < 0.08) {
      return this.ensureBaseGrid();
    }

    const key = clamped.join(',');
    const existing = this.refinedCache.get(key);
    if (existing && Date.now() - existing.fetchedAt < 10 * 60 * 1000) {
      this.refinedGrid = existing;
      return existing;
    }

    const grid = await this.fetchGrid(key, clamped, 7, 5);
    if (this.refinedCache.size > 12) {
      const oldest = this.refinedCache.keys().next().value;
      if (oldest) this.refinedCache.delete(oldest);
    }
    this.refinedCache.set(key, grid);
    this.refinedGrid = grid;
    return grid;
  }

  getActiveGrid(): WeatherGrid | null {
    return this.refinedGrid ?? this.baseGrid;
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

    const url = `${OPEN_METEO_URL}?latitude=${lats}&longitude=${lngs}&hourly=${HOURLY_VARS}&forecast_days=2&timezone=auto`;
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Open-Meteo HTTP ${res.status}`);
    }

    const json = await res.json();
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
    };
  }

  renderLayer(
    layer: 'snow' | 'cloud' | 'wind',
    hourIdx: number,
    cloudAltitude: CloudAltitude = 'total',
    gridOverride?: WeatherGrid | null
  ): RenderedWeatherOverlay | null {
    const grid = gridOverride ?? this.baseGrid;
    if (!grid) return null;

    let dataUrl = '';
    if (layer === 'snow') {
      dataUrl = renderGridToDataUrl(grid, hourIdx, (p) => p.snowDepthCm, snowHeightToRgba);
    } else if (layer === 'cloud') {
      dataUrl = renderGridToDataUrl(grid, hourIdx, getCloudAccessor(cloudAltitude), cloudCoverToRgba);
    } else {
      dataUrl = renderGridToDataUrl(grid, hourIdx, (p) => p.windSpeedKmh, windSpeedToRgba);
    }

    const { snowLabels, windArrows } = buildOverlayFeatures(grid, hourIdx);
    return {
      dataUrl,
      coordinates: bboxToImageCoords(grid.bbox),
      snowLabels,
      windArrows,
    };
  }

  sampleFromGrid(lng: number, lat: number, hourIdx: number): WeatherPointSample | null {
    const grid =
      this.refinedGrid && bboxContains(this.refinedGrid.bbox, lng, lat)
        ? this.refinedGrid
        : this.baseGrid && bboxContains(this.baseGrid.bbox, lng, lat)
          ? this.baseGrid
          : null;

    if (!grid) return null;
    const idx = Math.min(Math.max(0, hourIdx), Math.max(0, grid.times.length - 1));

    return {
      time: grid.times[idx] ?? '',
      snowDepthCm: sampleField(grid, (p) => p.snowDepthCm, idx, lng, lat),
      cloudTotal: sampleField(grid, (p) => p.cloudTotal, idx, lng, lat),
      cloudLow: sampleField(grid, (p) => p.cloudLow, idx, lng, lat),
      cloudMid: sampleField(grid, (p) => p.cloudMid, idx, lng, lat),
      cloudHigh: sampleField(grid, (p) => p.cloudHigh, idx, lng, lat),
      windSpeedKmh: sampleField(grid, (p) => p.windSpeedKmh, idx, lng, lat),
      windGustsKmh: sampleField(grid, (p) => p.windGustsKmh, idx, lng, lat),
      windDirectionDeg: sampleAngleDeg(grid, idx, lng, lat),
      temperatureC: sampleField(grid, (p) => p.temperatureC, idx, lng, lat),
      freezingLevelM: sampleField(grid, (p) => p.freezingLevelM, idx, lng, lat),
      source: 'grid',
    };
  }

  async fetchPointWeather(lng: number, lat: number, hourIdx: number): Promise<WeatherPointSample> {
    const key = `${lat.toFixed(2)},${lng.toFixed(2)}`;
    let series = this.pointCache.get(key);

    if (!series) {
      const url = `${OPEN_METEO_URL}?latitude=${lat.toFixed(4)}&longitude=${lng.toFixed(4)}&hourly=${HOURLY_VARS}&forecast_days=2&timezone=auto`;
      const res = await fetch(url);
      if (!res.ok) {
        throw new Error(`Open-Meteo point HTTP ${res.status}`);
      }
      const raw = (await res.json()) as OpenMeteoResponse;
      const pt = normalizeGridPoint(raw, lng, lat);
      series = pt.times.map((time, i) => ({
        time,
        snowDepthCm: pt.snowDepthCm[i] ?? 0,
        cloudTotal: pt.cloudTotal[i] ?? 0,
        cloudLow: pt.cloudLow[i] ?? 0,
        cloudMid: pt.cloudMid[i] ?? 0,
        cloudHigh: pt.cloudHigh[i] ?? 0,
        windSpeedKmh: pt.windSpeedKmh[i] ?? 0,
        windGustsKmh: pt.windGustsKmh[i] ?? 0,
        windDirectionDeg: pt.windDirectionDeg[i] ?? 0,
        temperatureC: pt.temperatureC[i] ?? 0,
        freezingLevelM: pt.freezingLevelM[i] ?? 0,
        source: 'point' as const,
      }));
      this.pointCache.set(key, series);
    }

    const idx = Math.min(Math.max(0, hourIdx), Math.max(0, series.length - 1));
    return series[idx];
  }
}
