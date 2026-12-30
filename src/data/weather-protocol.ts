import { addProtocol } from 'maplibre-gl';
import {
  cloudOverlayToRgba,
  snowHeightToRgba,
  snowQualityToRgba,
  type Rgba,
} from '../config/scales';
import type { WeatherGrid, WeatherGridPoint, WeatherLayerId } from '../types';
import { EMPTY_TILE_RESPONSE, rgbaToMapLibreTile, type MapLibreTileData } from '../utils/tile-image';
import { tileYToLat, type DemTileCache } from './dem';
import {
  loadTerrainWindow,
  renderSurfaceTile,
  STATS_BLOCKS,
  SURFACE_TILE_SIZE,
  type SurfaceTile,
} from './surface-tile';
import { isSurfaceLayer, type SurfaceLayerId, type SurfaceWeatherStore } from './surface-weather';
import { analyzePointCloudProfile, bboxContains } from './weather-grid';

const DEFAULT_WEATHER_TILE_SIZE = 256;
const OUTER_EDGE_FEATHER_DEG = 0.12;
const MAX_STATS_TILES = 600;

/** Layers still drawn from the base and refined grids. */
export type GridTileLayerId = Exclude<WeatherLayerId, SurfaceLayerId>;

function tileXToLng(x: number, z: number): number {
  return (x / Math.pow(2, z)) * 360 - 180;
}

function bboxesIntersect(
  a: [number, number, number, number],
  b: [number, number, number, number]
): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

function layerAccessor(layer: Exclude<GridTileLayerId, 'cloud'>): (pt: WeatherGridPoint) => Float32Array {
  switch (layer) {
    case 'snow-height':
      return (p) => p.snowDepthCm;
    case 'snow-quality':
      return (p) => p.snowQuality;
  }
}

function layerColorFn(layer: Exclude<GridTileLayerId, 'cloud'>): (val: number) => Rgba {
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

interface CloudOverlaySlices {
  total: Float32Array;
  high4000: Float32Array;
  lowMid4000: Float32Array;
}

function extractCloudOverlaySlices(grid: WeatherGrid, hourIdx: number): CloudOverlaySlices {
  const n = grid.cols * grid.rows;
  const total = new Float32Array(n);
  const high4000 = new Float32Array(n);
  const lowMid4000 = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const profile = analyzePointCloudProfile(grid.points[i], hourIdx);
    total[i] = profile.totalPct;
    high4000[i] = profile.highCloudAbove4000Pct;
    lowMid4000[i] = profile.lowMidCloudBelow4000Pct;
  }
  return { total, high4000, lowMid4000 };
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
 * Temperature, precipitation and wind are drawn by `renderSurfaceTile` instead.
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

  const isCloud = layer === 'cloud';
  const accessor = isCloud ? null : layerAccessor(layer);
  const colorFn = isCloud ? null : layerColorFn(layer);

  // Pre-extract flat Float32Array slices once per tile (avoids per-pixel allocations)
  const baseScalar = !isCloud && accessor && useBase && baseGrid ? extractScalarSlice(baseGrid, accessor, hourIdx) : null;
  const refinedScalar = !isCloud && accessor && useRefined && refinedGrid ? extractScalarSlice(refinedGrid, accessor, hourIdx) : null;
  const baseCloud = isCloud && useBase && baseGrid ? extractCloudOverlaySlices(baseGrid, hourIdx) : null;
  const refinedCloud = isCloud && useRefined && refinedGrid ? extractCloudOverlaySlices(refinedGrid, hourIdx) : null;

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

      if (isCloud) {
        let totalPct = 0;
        let highAbove4000Pct = 0;
        let lowMidBelow4000Pct = 0;

        if (inRefined && inBase && refinedGrid && baseGrid && refinedCloud && baseCloud) {
          const w = refinedBlendWeight(refinedGrid.bbox, lng, lat);
          if (w >= 0.999) {
            totalPct = sampleSliceBicubic(refinedCloud.total, refinedGrid.cols, refinedGrid.rows, refinedGrid.bbox, lng, lat);
            highAbove4000Pct = sampleSliceBicubic(refinedCloud.high4000, refinedGrid.cols, refinedGrid.rows, refinedGrid.bbox, lng, lat);
            lowMidBelow4000Pct = sampleSliceBicubic(refinedCloud.lowMid4000, refinedGrid.cols, refinedGrid.rows, refinedGrid.bbox, lng, lat);
          } else {
            const rt = sampleSliceBicubic(refinedCloud.total, refinedGrid.cols, refinedGrid.rows, refinedGrid.bbox, lng, lat);
            const rh = sampleSliceBicubic(refinedCloud.high4000, refinedGrid.cols, refinedGrid.rows, refinedGrid.bbox, lng, lat);
            const rl = sampleSliceBicubic(refinedCloud.lowMid4000, refinedGrid.cols, refinedGrid.rows, refinedGrid.bbox, lng, lat);
            const bt = sampleSliceBicubic(baseCloud.total, baseGrid.cols, baseGrid.rows, baseGrid.bbox, lng, lat);
            const bh = sampleSliceBicubic(baseCloud.high4000, baseGrid.cols, baseGrid.rows, baseGrid.bbox, lng, lat);
            const bl = sampleSliceBicubic(baseCloud.lowMid4000, baseGrid.cols, baseGrid.rows, baseGrid.bbox, lng, lat);
            totalPct = rt * w + bt * (1 - w);
            highAbove4000Pct = rh * w + bh * (1 - w);
            lowMidBelow4000Pct = rl * w + bl * (1 - w);
          }
        } else if (inRefined && refinedGrid && refinedCloud) {
          totalPct = sampleSliceBicubic(refinedCloud.total, refinedGrid.cols, refinedGrid.rows, refinedGrid.bbox, lng, lat);
          highAbove4000Pct = sampleSliceBicubic(refinedCloud.high4000, refinedGrid.cols, refinedGrid.rows, refinedGrid.bbox, lng, lat);
          lowMidBelow4000Pct = sampleSliceBicubic(refinedCloud.lowMid4000, refinedGrid.cols, refinedGrid.rows, refinedGrid.bbox, lng, lat);
        } else if (baseGrid && baseCloud) {
          totalPct = sampleSliceBicubic(baseCloud.total, baseGrid.cols, baseGrid.rows, baseGrid.bbox, lng, lat);
          highAbove4000Pct = sampleSliceBicubic(baseCloud.high4000, baseGrid.cols, baseGrid.rows, baseGrid.bbox, lng, lat);
          lowMidBelow4000Pct = sampleSliceBicubic(baseCloud.lowMid4000, baseGrid.cols, baseGrid.rows, baseGrid.bbox, lng, lat);
        }

        color = cloudOverlayToRgba(totalPct, highAbove4000Pct, lowMidBelow4000Pct);
      } else if (colorFn) {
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

interface SurfaceTileStats extends Pick<SurfaceTile, 'blockMin' | 'blockMax'> {
  stamp: number;
  z: number;
  x: number;
  y: number;
}

export class WeatherProtocolManager {
  private registered = false;
  private version = 1;
  private baseGrid: WeatherGrid | null = null;
  private refinedGrid: WeatherGrid | null = null;
  private hourIdx = 0;
  private surfaceTime = '';
  private surfaceVersion = 0;
  /** Counts changes of the surface forecast or hour; tile stats of older states are ignored. */
  private surfaceStamp = 0;
  private stats = new Map<string, SurfaceTileStats>();

  constructor(
    private readonly surface: SurfaceWeatherStore,
    private readonly demCache: DemTileCache
  ) {}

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

      if (isSurfaceLayer(layer)) {
        return this.renderSurface(layer, z, x, y, abortController.signal);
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

  private async renderSurface(
    layer: SurfaceLayerId,
    z: number,
    x: number,
    y: number,
    signal: AbortSignal
  ): Promise<{ data: MapLibreTileData }> {
    if (!this.surfaceTime || this.surface.size === 0) return EMPTY_TILE_RESPONSE();
    const terrain = await loadTerrainWindow(layer, z, x, y, (dz, dx, dy) =>
      this.demCache.getTile(dz, dx, dy, signal)
    );
    if (signal.aborted) throw new DOMException('Tile request aborted', 'AbortError');

    const stamp = this.surfaceStamp;
    const tile = renderSurfaceTile({
      layer,
      z,
      x,
      y,
      time: this.surfaceTime,
      store: this.surface,
      terrain,
    });
    const key = `${layer}/${z}/${x}/${y}`;
    this.stats.delete(key);
    this.stats.set(key, { stamp, z, x, y, blockMin: tile.blockMin, blockMax: tile.blockMax });
    if (this.stats.size > MAX_STATS_TILES) {
      this.stats.delete(this.stats.keys().next().value!);
    }
    if (!tile.hasVisible) return EMPTY_TILE_RESPONSE();
    return rgbaToMapLibreTile(tile.rgba, SURFACE_TILE_SIZE, SURFACE_TILE_SIZE, signal);
  }

  /** Lowest and highest value drawn inside the view, from the tiles on screen. */
  getSurfaceRange(
    layer: SurfaceLayerId,
    bbox: [number, number, number, number],
    zoom: number
  ): { min: number; max: number } | null {
    let min = Infinity;
    let max = -Infinity;
    for (const [key, t] of this.stats) {
      if (t.stamp !== this.surfaceStamp || !key.startsWith(`${layer}/`)) continue;
      if (t.z < Math.floor(zoom) - 1 || t.z > Math.ceil(zoom) + 1) continue;
      for (let b = 0; b < t.blockMin.length; b++) {
        const bx = t.x + (b % STATS_BLOCKS) / STATS_BLOCKS;
        const by = t.y + Math.floor(b / STATS_BLOCKS) / STATS_BLOCKS;
        const block: [number, number, number, number] = [
          tileXToLng(bx, t.z),
          tileYToLat(by + 1 / STATS_BLOCKS, t.z),
          tileXToLng(bx + 1 / STATS_BLOCKS, t.z),
          tileYToLat(by, t.z),
        ];
        if (!bboxesIntersect(block, bbox)) continue;
        min = Math.min(min, t.blockMin[b]);
        max = Math.max(max, t.blockMax[b]);
      }
    }
    return Number.isFinite(min) ? { min, max } : null;
  }

  /** Points the surface layers at a forecast hour ("YYYY-MM-DDTHH:00"). */
  updateSurfaceState(time: string): number {
    const surfaceVersion = this.surface.getVersion();
    if (this.surfaceTime !== time || this.surfaceVersion !== surfaceVersion) {
      this.surfaceTime = time;
      this.surfaceVersion = surfaceVersion;
      this.surfaceStamp += 1;
      this.version += 1;
    }
    return this.version;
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
