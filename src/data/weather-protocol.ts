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
import { bboxContains, sampleCloudAltitude, sampleField } from './weather-grid';

const DEFAULT_WEATHER_TILE_SIZE = 128;
const REFINED_BLEND_MARGIN_DEG = 0.05;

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
  const distEdge = Math.min(lng - w, e - lng, lat - s, n - lat);
  return Math.min(1, Math.max(0, distEdge / REFINED_BLEND_MARGIN_DEG));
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
 * ensuring full Alps coverage at every zoom level and crisp draping on MapLibre 3D terrain.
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

        if (inRefined && inBase && refinedGrid && baseGrid) {
          const w = refinedBlendWeight(refinedGrid.bbox, lng, lat);
          if (w >= 0.999) {
            const s = sampleCloudAltitude(refinedGrid, hourIdx, lng, lat);
            cloudPct = s.cloudPct;
            cloudAltM = s.cloudAltM;
          } else {
            const sr = sampleCloudAltitude(refinedGrid, hourIdx, lng, lat);
            const sb = sampleCloudAltitude(baseGrid, hourIdx, lng, lat);
            cloudPct = sr.cloudPct * w + sb.cloudPct * (1 - w);
            if (sr.cloudAltM !== null && sb.cloudAltM !== null) {
              cloudAltM = sr.cloudAltM * w + sb.cloudAltM * (1 - w);
            } else {
              cloudAltM = sr.cloudAltM ?? sb.cloudAltM;
            }
          }
        } else if (inRefined && refinedGrid) {
          const s = sampleCloudAltitude(refinedGrid, hourIdx, lng, lat);
          cloudPct = s.cloudPct;
          cloudAltM = s.cloudAltM;
        } else if (baseGrid) {
          const s = sampleCloudAltitude(baseGrid, hourIdx, lng, lat);
          cloudPct = s.cloudPct;
          cloudAltM = s.cloudAltM;
        }

        const offsetM = cloudPct >= 10 && cloudAltM !== null ? cloudAltM - pinGroundAltM : null;
        color = cloudPinOffsetToRgba(offsetM, cloudPct);
      } else {
        let val = 0;
        if (inRefined && inBase && refinedGrid && baseGrid) {
          const w = refinedBlendWeight(refinedGrid.bbox, lng, lat);
          if (w >= 0.999) {
            val = sampleField(refinedGrid, accessor, hourIdx, lng, lat);
          } else {
            const vr = sampleField(refinedGrid, accessor, hourIdx, lng, lat);
            const vb = sampleField(baseGrid, accessor, hourIdx, lng, lat);
            val = vr * w + vb * (1 - w);
          }
        } else if (inRefined && refinedGrid) {
          val = sampleField(refinedGrid, accessor, hourIdx, lng, lat);
        } else if (baseGrid) {
          val = sampleField(baseGrid, accessor, hourIdx, lng, lat);
        }
        color = colorFn(val);
      }

      if (color[3] > 0) {
        const p = (rowOffset + px) * 4;
        rgba[p] = color[0];
        rgba[p + 1] = color[1];
        rgba[p + 2] = color[2];
        rgba[p + 3] = color[3];
        hasVisible = true;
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
