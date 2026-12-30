import { addProtocol } from 'maplibre-gl';
import {
  snowHeightToRgba,
  snowQualityToRgba,
  type Rgba,
} from '../config/scales';
import type { WeatherGrid, WeatherGridPoint, WeatherLayerId } from '../types';
import { EMPTY_TILE_RESPONSE, rgbaToMapLibreTile, type MapLibreTileData } from '../utils/tile-image';
import { tileYToLat } from './dem';
import type { SurfaceLayerId } from './surface-weather';
import { bboxContains } from './weather-grid';

const DEFAULT_WEATHER_TILE_SIZE = 256;
const OUTER_EDGE_FEATHER_DEG = 0.12;

/** Layers drawn from the base and refined grids. The others are drawn on the GPU, see `gpu-tile-layer.ts`. */
export type GridTileLayerId = Exclude<WeatherLayerId, SurfaceLayerId | 'cloud'>;

function tileXToLng(x: number, z: number): number {
  return (x / Math.pow(2, z)) * 360 - 180;
}

function bboxesIntersect(
  a: [number, number, number, number],
  b: [number, number, number, number]
): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

function layerAccessor(layer: GridTileLayerId): (pt: WeatherGridPoint) => Float32Array {
  switch (layer) {
    case 'snow-height':
      return (p) => p.snowDepthCm;
    case 'snow-quality':
      return (p) => p.snowQuality;
  }
}

function layerColorFn(layer: GridTileLayerId): (val: number) => Rgba {
  switch (layer) {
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
export function sampleSliceBicubic(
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

interface GridSlice {
  grid: WeatherGrid;
  values: Float32Array;
}

/** Value drawn at a place: the refined grid, fading into the base grid at its edges. NaN outside both. */
function blendGrids(base: GridSlice | null, refined: GridSlice | null, lng: number, lat: number): number {
  const sample = ({ grid, values }: GridSlice) =>
    sampleSliceBicubic(values, grid.cols, grid.rows, grid.bbox, lng, lat);
  const inBase = base !== null && bboxContains(base.grid.bbox, lng, lat);
  if (refined === null || !bboxContains(refined.grid.bbox, lng, lat)) return inBase ? sample(base) : NaN;
  const w = inBase ? refinedBlendWeight(refined.grid.bbox, lng, lat) : 1;
  return w >= 0.999 ? sample(refined) : sample(refined) * w + sample(base!) * (1 - w);
}

/** The value behind the color that `renderWeatherTileRgba` draws at a place. NaN without a forecast. */
export function gridValueAt(
  layer: GridTileLayerId,
  baseGrid: WeatherGrid | null,
  refinedGrid: WeatherGrid | null,
  hourIdx: number,
  lng: number,
  lat: number
): number {
  const slice = (grid: WeatherGrid | null) =>
    grid && { grid, values: extractScalarSlice(grid, layerAccessor(layer), hourIdx) };
  return blendGrids(slice(baseGrid), slice(refinedGrid), lng, lat);
}

export interface RenderWeatherTileParams {
  layer: GridTileLayerId;
  z: number;
  x: number;
  y: number;
  tileSize?: number;
  baseGrid: WeatherGrid | null;
  refinedGrid: WeatherGrid | null;
  hourIdx: number;
}

/**
 * Pure Web Mercator raster tile renderer for the grid-based weather overlays.
 * Temperature, precipitation and wind are drawn by `SurfaceGroundLayer` instead.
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

  const colorFn = layerColorFn(layer);

  // Pre-extract flat Float32Array slices once per tile (avoids per-pixel allocations)
  const slice = (grid: WeatherGrid) => ({
    grid,
    values: extractScalarSlice(grid, layerAccessor(layer), hourIdx),
  });
  const base = useBase ? slice(baseGrid) : null;
  const refined = useRefined ? slice(refinedGrid) : null;

  let hasVisible = false;

  for (let py = 0; py < tileSize; py++) {
    const lat = tileYToLat(y + (py + 0.5) / tileSize, z);
    const rowOffset = py * tileSize;

    for (let px = 0; px < tileSize; px++) {
      const lng = lngs[px];
      const val = blendGrids(base, refined, lng, lat);
      if (Number.isNaN(val)) continue;
      const color: Rgba = colorFn(val);

      if (color[3] > 0) {
        let alpha = color[3];
        if (base && !(refined && bboxContains(refined.grid.bbox, lng, lat))) {
          const edgeFactor = outerEdgeAlphaFactor(base.grid.bbox, lng, lat);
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

export class WeatherProtocolManager {
  private registered = false;
  private version = 1;
  private baseGrid: WeatherGrid | null = null;
  private refinedGrid: WeatherGrid | null = null;
  private hourIdx = 0;

  constructor(
    /** Tiles are drawn on the page's own thread. Each one waits for its turn, so controls stay quick. */
    private readonly turn: () => Promise<void> = () => Promise.resolve()
  ) {}

  register(): void {
    if (this.registered) return;
    this.registered = true;

    addProtocol('weather', async (params, abortController): Promise<{ data: MapLibreTileData }> => {
      if (abortController.signal.aborted) {
        throw new DOMException('Tile request aborted', 'AbortError');
      }

      const match = params.url.match(
        /^weather:\/\/v\d+\/(snow-height|snow-quality)\/(\d+)\/(\d+)\/(\d+)/
      );
      if (!match) {
        throw new Error(`Invalid weather tile URL: ${params.url}`);
      }

      const layer = match[1] as GridTileLayerId;
      const z = Number(match[2]);
      const x = Number(match[3]);
      const y = Number(match[4]);

      await this.turn();
      if (abortController.signal.aborted) {
        throw new DOMException('Tile request aborted', 'AbortError');
      }

      const { rgba, hasVisible } = renderWeatherTileRgba({
        layer,
        z,
        x,
        y,
        tileSize: DEFAULT_WEATHER_TILE_SIZE,
        baseGrid: this.baseGrid,
        refinedGrid: this.refinedGrid,
        hourIdx: this.hourIdx,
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
    hourIdx: number
  ): number {
    const changed =
      this.baseGrid !== baseGrid ||
      this.refinedGrid !== refinedGrid ||
      this.hourIdx !== hourIdx;

    this.baseGrid = baseGrid;
    this.refinedGrid = refinedGrid;
    this.hourIdx = hourIdx;

    if (changed) {
      this.version += 1;
    }

    return this.version;
  }

  getVersion(): number {
    return this.version;
  }
}
