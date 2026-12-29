import { addProtocol } from 'maplibre-gl';
import {
  cloudPinOffsetToRgba,
  cloudTotalToRgba,
  groundTempToRgba,
  precipitationToRgba,
  snowHeightToRgba,
  snowQualityToRgba,
  windSpeedToRgba,
  type Rgba,
} from '../config/scales';
import type { WeatherGrid, WeatherGridPoint, WeatherLayerId } from '../types';
import { EMPTY_TILE_RESPONSE, rgbaToMapLibreTile, type MapLibreTileData } from '../utils/tile-image';
import { tileYToLat } from './dem';
import { bboxContains, estimateCloudAltitudeForInterpolation } from './weather-grid';

const DEFAULT_WEATHER_TILE_SIZE = 256;
const OUTER_EDGE_FEATHER_DEG = 0.12;

function tileXToLng(x: number, z: number): number {
  return (x / Math.pow(2, z)) * 360 - 180;
}

function bboxesIntersect(
  a: [number, number, number, number],
  b: [number, number, number, number]
): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

function layerAccessor(layer: WeatherLayerId): (pt: WeatherGridPoint) => Float32Array {
  switch (layer) {
    case 'cloud':
      return (p) => p.cloudTotal;
    case 'wind':
      return (p) => p.windSpeedKmh;
    case 'temp':
      return (p) => p.groundTempC;
    case 'precip':
      return (p) => p.precipMm;
    case 'snow-height':
      return (p) => p.snowDepthCm;
    case 'snow-quality':
      return (p) => p.snowQuality;
  }
}

function layerColorFn(layer: WeatherLayerId): (val: number) => Rgba {
  switch (layer) {
    case 'cloud':
      return cloudTotalToRgba;
    case 'wind':
      return windSpeedToRgba;
    case 'temp':
      return groundTempToRgba;
    case 'precip':
      return precipitationToRgba;
    case 'snow-height':
      return snowHeightToRgba;
    case 'snow-quality':
      return snowQualityToRgba;
  }
}

function smoothstep01(t: number): number {
  const c = t <= 0 ? 0 : t >= 1 ? 1 : t;
  return c * c * (3 - 2 * c);
}

/**
 * Computes smooth 0..1 blend weight inside a refined grid bbox so transitions
 * back to the Alps base grid have zero visible seam.
 */
function refinedBlendWeight(
  bbox: [number, number, number, number],
  lng: number,
  lat: number
): number {
  const [w, s, e, n] = bbox;
  if (lng < w || lng > e || lat < s || lat > n) return 0;
  const margin = Math.min(0.05, (e - w) * 0.14, (n - s) * 0.14);
  if (margin <= 0) return 1;
  const distEdge = Math.min(lng - w, e - lng, lat - s, n - lat);
  return smoothstep01(distEdge / margin);
}

function outerEdgeAlphaFactor(
  bbox: [number, number, number, number],
  lng: number,
  lat: number
): number {
  const [w, s, e, n] = bbox;
  const distEdge = Math.min(lng - w, e - lng, lat - s, n - lat);
  if (distEdge >= OUTER_EDGE_FEATHER_DEG) return 1;
  if (distEdge <= 0) return 0;
  return smoothstep01(distEdge / OUTER_EDGE_FEATHER_DEG);
}

function clampIdx(hourIdx: number, len: number): number {
  if (len <= 0) return 0;
  return Math.min(len - 1, Math.max(0, hourIdx));
}

function extractScalarSlice(
  grid: WeatherGrid,
  accessor: (pt: WeatherGridPoint) => Float32Array,
  hourIdx: number
): Float32Array {
  const n = grid.cols * grid.rows;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const arr = accessor(grid.points[i]);
    out[i] = arr.length === 0 ? 0 : arr[clampIdx(hourIdx, arr.length)];
  }
  return out;
}

function extractCloudPinSlices(
  grid: WeatherGrid,
  hourIdx: number
): { pct: Float32Array; alt: Float32Array } {
  const n = grid.cols * grid.rows;
  const pct = new Float32Array(n);
  const alt = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const pt = grid.points[i];
    pct[i] = pt.cloudTotal.length === 0 ? 0 : pt.cloudTotal[clampIdx(hourIdx, pt.cloudTotal.length)];
    const a = estimateCloudAltitudeForInterpolation(pt, hourIdx);
    alt[i] = a === null ? Number.NaN : a;
  }
  return { pct, alt };
}

function catmullRom(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

/**
 * Clamped Catmull-Rom bicubic sampler: eliminates bilinear diamond/grid-crease
 * artifacts while strictly clamping output to [min(4 corners), max(4 corners)]
 * so interpolated values never overshoot below 0 or above local extrema.
 */
function sampleSliceBicubic(
  slice: Float32Array,
  cols: number,
  rows: number,
  bbox: [number, number, number, number],
  lng: number,
  lat: number
): number {
  const [west, south, east, north] = bbox;
  const u = east === west ? 0 : Math.max(0, Math.min(1, (lng - west) / (east - west)));
  const v = north === south ? 0 : Math.max(0, Math.min(1, (lat - south) / (north - south)));

  const x = u * (cols - 1);
  const y = v * (rows - 1);
  const c1 = Math.floor(x);
  const r1 = Math.floor(y);
  const c2 = Math.min(cols - 1, c1 + 1);
  const r2 = Math.min(rows - 1, r1 + 1);
  const fx = x - c1;
  const fy = y - r1;

  const v00 = slice[r1 * cols + c1];
  const v10 = slice[r1 * cols + c2];
  const v01 = slice[r2 * cols + c1];
  const v11 = slice[r2 * cols + c2];

  if (cols < 3 || rows < 3) {
    return (
      v00 * (1 - fx) * (1 - fy) +
      v10 * fx * (1 - fy) +
      v01 * (1 - fx) * fy +
      v11 * fx * fy
    );
  }

  const c0 = Math.max(0, c1 - 1);
  const c3 = Math.min(cols - 1, c1 + 2);
  const r0 = Math.max(0, r1 - 1);
  const r3 = Math.min(rows - 1, r1 + 2);

  const rowVal = (r: number) => {
    const base = r * cols;
    return catmullRom(slice[base + c0], slice[base + c1], slice[base + c2], slice[base + c3], fx);
  };

  const raw = catmullRom(rowVal(r0), rowVal(r1), rowVal(r2), rowVal(r3), fy);
  const lo = Math.min(v00, v10, v01, v11);
  const hi = Math.max(v00, v10, v01, v11);
  return raw < lo ? lo : raw > hi ? hi : raw;
}

function sampleCloudPinFromSlices(
  pctSlice: Float32Array,
  altSlice: Float32Array,
  cols: number,
  rows: number,
  bbox: [number, number, number, number],
  lng: number,
  lat: number
): { cloudPct: number; cloudAltM: number | null } {
  const cloudPct = sampleSliceBicubic(pctSlice, cols, rows, bbox, lng, lat);
  if (cloudPct < 5) {
    return { cloudPct, cloudAltM: null };
  }

  const [west, south, east, north] = bbox;
  const u = east === west ? 0 : Math.max(0, Math.min(1, (lng - west) / (east - west)));
  const v = north === south ? 0 : Math.max(0, Math.min(1, (lat - south) / (north - south)));

  const x = u * (cols - 1);
  const y = v * (rows - 1);
  const c0 = Math.floor(x);
  const r0 = Math.floor(y);
  const c1 = Math.min(cols - 1, c0 + 1);
  const r1 = Math.min(rows - 1, r0 + 1);
  const fx = x - c0;
  const fy = y - r0;

  const i00 = r0 * cols + c0;
  const i10 = r0 * cols + c1;
  const i01 = r1 * cols + c0;
  const i11 = r1 * cols + c1;

  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;

  let wSum = 0;
  let altSum = 0;

  const a00 = altSlice[i00];
  const p00 = pctSlice[i00] - 5;
  if (Number.isFinite(a00) && p00 > 0) {
    const cw = w00 * p00;
    wSum += cw;
    altSum += a00 * cw;
  }

  const a10 = altSlice[i10];
  const p10 = pctSlice[i10] - 5;
  if (Number.isFinite(a10) && p10 > 0) {
    const cw = w10 * p10;
    wSum += cw;
    altSum += a10 * cw;
  }

  const a01 = altSlice[i01];
  const p01 = pctSlice[i01] - 5;
  if (Number.isFinite(a01) && p01 > 0) {
    const cw = w01 * p01;
    wSum += cw;
    altSum += a01 * cw;
  }

  const a11 = altSlice[i11];
  const p11 = pctSlice[i11] - 5;
  if (Number.isFinite(a11) && p11 > 0) {
    const cw = w11 * p11;
    wSum += cw;
    altSum += a11 * cw;
  }

  return {
    cloudPct,
    cloudAltM: wSum > 0 ? altSum / wSum : null,
  };
}

export interface RenderWeatherTileParams {
  layer: WeatherLayerId;
  z: number;
  x: number;
  y: number;
  tileSize?: number;
  baseGrid: WeatherGrid | null;
  refinedGrid: WeatherGrid | null;
  hourIdx: number;
  pinGroundAltM: number | null;
}

/**
 * Pure Web Mercator raster tile renderer for weather overlays.
 * Samples `refinedGrid` inside its bbox with seamless edge blending back into `baseGrid`,
 * using clamped bicubic interpolation for smooth atmospheric fields and crisp 3D draping.
 */
export function renderWeatherTileRgba(params: RenderWeatherTileParams): {
  rgba: Uint8ClampedArray<ArrayBuffer>;
  hasVisible: boolean;
} {
  const {
    layer,
    z,
    x,
    y,
    tileSize = DEFAULT_WEATHER_TILE_SIZE,
    baseGrid,
    refinedGrid,
    hourIdx,
    pinGroundAltM,
  } = params;

  const rgba = new Uint8ClampedArray(tileSize * tileSize * 4);
  if (!baseGrid && !refinedGrid) {
    return { rgba, hasVisible: false };
  }

  const west = tileXToLng(x, z);
  const east = tileXToLng(x + 1, z);
  const north = tileYToLat(y, z);
  const south = tileYToLat(y + 1, z);
  const tileBbox: [number, number, number, number] = [west, south, east, north];

  const useBase = baseGrid !== null && bboxesIntersect(tileBbox, baseGrid.bbox);
  const useRefined = refinedGrid !== null && bboxesIntersect(tileBbox, refinedGrid.bbox);
  if (!useBase && !useRefined) {
    return { rgba, hasVisible: false };
  }

  const lngs = new Float64Array(tileSize);
  for (let px = 0; px < tileSize; px++) {
    lngs[px] = west + ((px + 0.5) / tileSize) * (east - west);
  }

  const isCloudPin = layer === 'cloud' && pinGroundAltM !== null;
  const accessor = layerAccessor(layer);
  const colorFn = layerColorFn(layer);

  // Pre-extract flat Float32Array slices once per tile (avoids per-pixel allocations)
  const baseScalar = !isCloudPin && useBase && baseGrid ? extractScalarSlice(baseGrid, accessor, hourIdx) : null;
  const refinedScalar = !isCloudPin && useRefined && refinedGrid ? extractScalarSlice(refinedGrid, accessor, hourIdx) : null;
  const baseCloudPin = isCloudPin && useBase && baseGrid ? extractCloudPinSlices(baseGrid, hourIdx) : null;
  const refinedCloudPin = isCloudPin && useRefined && refinedGrid ? extractCloudPinSlices(refinedGrid, hourIdx) : null;

  let hasVisible = false;

  for (let py = 0; py < tileSize; py++) {
    const lat = tileYToLat(y + (py + 0.5) / tileSize, z);
    const rowOffset = py * tileSize;

    for (let px = 0; px < tileSize; px++) {
      const lng = lngs[px];
      const inRefined = useRefined && refinedGrid !== null && bboxContains(refinedGrid.bbox, lng, lat);
      const inBase = useBase && baseGrid !== null && bboxContains(baseGrid.bbox, lng, lat);
      if (!inRefined && !inBase) continue;

      let color: Rgba = [0, 0, 0, 0];

      if (isCloudPin) {
        let cloudPct = 0;
        let cloudAltM: number | null = null;

        if (inRefined && inBase && refinedGrid && baseGrid && refinedCloudPin && baseCloudPin) {
          const w = refinedBlendWeight(refinedGrid.bbox, lng, lat);
          if (w >= 0.999) {
            const s = sampleCloudPinFromSlices(
              refinedCloudPin.pct,
              refinedCloudPin.alt,
              refinedGrid.cols,
              refinedGrid.rows,
              refinedGrid.bbox,
              lng,
              lat
            );
            cloudPct = s.cloudPct;
            cloudAltM = s.cloudAltM;
          } else {
            const sr = sampleCloudPinFromSlices(
              refinedCloudPin.pct,
              refinedCloudPin.alt,
              refinedGrid.cols,
              refinedGrid.rows,
              refinedGrid.bbox,
              lng,
              lat
            );
            const sb = sampleCloudPinFromSlices(
              baseCloudPin.pct,
              baseCloudPin.alt,
              baseGrid.cols,
              baseGrid.rows,
              baseGrid.bbox,
              lng,
              lat
            );
            cloudPct = sr.cloudPct * w + sb.cloudPct * (1 - w);
            const wr = sr.cloudAltM !== null ? w * Math.max(0, sr.cloudPct - 5) : 0;
            const wb = sb.cloudAltM !== null ? (1 - w) * Math.max(0, sb.cloudPct - 5) : 0;
            if (wr + wb > 0) {
              cloudAltM = ((sr.cloudAltM ?? 0) * wr + (sb.cloudAltM ?? 0) * wb) / (wr + wb);
            } else {
              cloudAltM = sr.cloudAltM ?? sb.cloudAltM;
            }
          }
        } else if (inRefined && refinedGrid && refinedCloudPin) {
          const s = sampleCloudPinFromSlices(
            refinedCloudPin.pct,
            refinedCloudPin.alt,
            refinedGrid.cols,
            refinedGrid.rows,
            refinedGrid.bbox,
            lng,
            lat
          );
          cloudPct = s.cloudPct;
          cloudAltM = s.cloudAltM;
        } else if (baseGrid && baseCloudPin) {
          const s = sampleCloudPinFromSlices(
            baseCloudPin.pct,
            baseCloudPin.alt,
            baseGrid.cols,
            baseGrid.rows,
            baseGrid.bbox,
            lng,
            lat
          );
          cloudPct = s.cloudPct;
          cloudAltM = s.cloudAltM;
        }

        const offsetM = cloudPct >= 10 && cloudAltM !== null ? cloudAltM - pinGroundAltM : null;
        color = cloudPinOffsetToRgba(offsetM, cloudPct);
      } else {
        let val = 0;
        if (inRefined && inBase && refinedGrid && baseGrid && refinedScalar && baseScalar) {
          const w = refinedBlendWeight(refinedGrid.bbox, lng, lat);
          if (w >= 0.999) {
            val = sampleSliceBicubic(refinedScalar, refinedGrid.cols, refinedGrid.rows, refinedGrid.bbox, lng, lat);
          } else {
            const vr = sampleSliceBicubic(refinedScalar, refinedGrid.cols, refinedGrid.rows, refinedGrid.bbox, lng, lat);
            const vb = sampleSliceBicubic(baseScalar, baseGrid.cols, baseGrid.rows, baseGrid.bbox, lng, lat);
            val = vr * w + vb * (1 - w);
          }
        } else if (inRefined && refinedGrid && refinedScalar) {
          val = sampleSliceBicubic(refinedScalar, refinedGrid.cols, refinedGrid.rows, refinedGrid.bbox, lng, lat);
        } else if (baseGrid && baseScalar) {
          val = sampleSliceBicubic(baseScalar, baseGrid.cols, baseGrid.rows, baseGrid.bbox, lng, lat);
        }
        color = colorFn(val);
      }

      if (color[3] > 0) {
        let alpha = color[3];
        if (!inRefined && inBase && baseGrid) {
          const edgeFactor = outerEdgeAlphaFactor(baseGrid.bbox, lng, lat);
          if (edgeFactor < 1) {
            alpha = Math.round(alpha * edgeFactor);
          }
        }
        if (alpha > 0) {
          const p = (rowOffset + px) * 4;
          rgba[p] = color[0];
          rgba[p + 1] = color[1];
          rgba[p + 2] = color[2];
          rgba[p + 3] = alpha;
          hasVisible = true;
        }
      }
    }
  }

  return { rgba, hasVisible };
}

export interface WeatherProtocolVersions {
  weatherVersion: number;
  cloudVersion: number;
}

export class WeatherProtocolManager {
  private registered = false;
  private weatherVersion = 1;
  private cloudVersion = 1;
  private baseGrid: WeatherGrid | null = null;
  private refinedGrid: WeatherGrid | null = null;
  private hourIdx = 0;
  private pinGroundAltM: number | null = null;

  register(): void {
    if (this.registered) return;
    this.registered = true;

    addProtocol('weather', async (params, abortController): Promise<{ data: MapLibreTileData }> => {
      if (abortController.signal.aborted) {
        throw new DOMException('Tile request aborted', 'AbortError');
      }

      const match = params.url.match(
        /^weather:\/\/v\d+\/(cloud|wind|temp|precip|snow-height|snow-quality)\/(\d+)\/(\d+)\/(\d+)/
      );
      if (!match) {
        throw new Error(`Invalid weather tile URL: ${params.url}`);
      }

      const layer = match[1] as WeatherLayerId;
      const z = Number(match[2]);
      const x = Number(match[3]);
      const y = Number(match[4]);

      const { rgba, hasVisible } = renderWeatherTileRgba({
        layer,
        z,
        x,
        y,
        tileSize: DEFAULT_WEATHER_TILE_SIZE,
        baseGrid: this.baseGrid,
        refinedGrid: this.refinedGrid,
        hourIdx: this.hourIdx,
        pinGroundAltM: this.pinGroundAltM,
      });

      if (abortController.signal.aborted) {
        throw new DOMException('Tile request aborted', 'AbortError');
      }

      if (!hasVisible) {
        return EMPTY_TILE_RESPONSE();
      }
      return rgbaToMapLibreTile(
        rgba,
        DEFAULT_WEATHER_TILE_SIZE,
        DEFAULT_WEATHER_TILE_SIZE,
        abortController.signal
      );
    });
  }

  updateState(
    baseGrid: WeatherGrid | null,
    refinedGrid: WeatherGrid | null,
    hourIdx: number,
    pinGroundAltM: number | null
  ): WeatherProtocolVersions {
    const gridOrTimeChanged =
      this.baseGrid !== baseGrid ||
      this.refinedGrid !== refinedGrid ||
      this.hourIdx !== hourIdx;
    const pinChanged = this.pinGroundAltM !== pinGroundAltM;

    this.baseGrid = baseGrid;
    this.refinedGrid = refinedGrid;
    this.hourIdx = hourIdx;
    this.pinGroundAltM = pinGroundAltM;

    if (gridOrTimeChanged) {
      this.weatherVersion += 1;
      this.cloudVersion += 1;
    } else if (pinChanged) {
      this.cloudVersion += 1;
    }

    return {
      weatherVersion: this.weatherVersion,
      cloudVersion: this.cloudVersion,
    };
  }

  getVersion(): number {
    return this.weatherVersion;
  }

  getVersionForLayer(layer: WeatherLayerId): number {
    return layer === 'cloud' ? this.cloudVersion : this.weatherVersion;
  }
}
