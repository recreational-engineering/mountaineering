import { addProtocol } from 'maplibre-gl';
import { cloudGroundRgba } from '../config/scales';
import {
  altitudeFromMercatorZ,
  buildCloudField,
  PUFF_INSTANCE_STRIDE_FLOATS,
  PUFF_TEMPLATE,
  PUFF_VERTEX_STRIDE_FLOATS,
  type CloudField,
} from '../map/cloud-3d-geometry';
import type { WeatherGrid } from '../types';
import {
  createAbortError,
  EMPTY_TILE_RESPONSE,
  rgbaToMapLibreTile,
  type MapLibreTileData,
} from '../utils/tile-image';
import { metersPerPixelAtLat, tileYToLat, type DemTile, type DemTileCache } from './dem';
import { sampleSliceBicubic } from './weather-protocol';

export const CLOUD_TILE_SIZE = 512;
/** Deepest zoom with its own tiles. Keeps the edge of the green sharp when zoomed right in. */
export const CLOUD_TILE_MAX_ZOOM = 16;
const DEM_MAX_ZOOM = 14;
/** The high-cloud forecast is smooth, so it is evaluated every few pixels and interpolated. */
const HIGH_CLOUD_STEP_PX = 8;
/** Tiles at or below this zoom use the same reduced cloud detail as the 3D view does there. */
const FAR_DETAIL_MAX_TILE_ZOOM = 7;
const RELIEF_STEEPNESS = 0.75;
const RELIEF_DARKEST = 0.55;
const RELIEF_BRIGHTEST = 1.3;

export interface CloudTileParams {
  field: CloudField;
  z: number;
  x: number;
  y: number;
  tileSize?: number;
  /** Ground altitude per pixel (m ASL). Without it, every cloud counts as above the ground. */
  groundM?: Float32Array | null;
  /** Relief light per pixel from `reliefLight`: 1 on flat ground, lower on slopes facing away. */
  light?: Float32Array | null;
}

/**
 * Looks straight down on the 3D clouds: altitude (m ASL) of the highest cloud surface over each
 * pixel, or -Infinity where no cloud is. Uses the same puffs and triangles as the 3D layer, so the
 * edge of the ground overlay is the vertical projection of the cloud that is drawn.
 */
export function rasterizeCloudTops(params: Omit<CloudTileParams, 'groundM' | 'light'>): Float32Array {
  const { field, z, x, y, tileSize = CLOUD_TILE_SIZE } = params;
  const tops = new Float32Array(tileSize * tileSize).fill(-Infinity);
  const scale = Math.pow(2, z) * tileSize;
  const offsetX = field.originX * scale - x * tileSize;
  const offsetY = field.originY * scale - y * tileSize;

  const { vertices } = PUFF_TEMPLATE;
  const indices =
    z <= FAR_DETAIL_MAX_TILE_ZOOM ? PUFF_TEMPLATE.topIndicesFar : PUFF_TEMPLATE.topIndicesNear;
  const vertexCount = vertices.length / PUFF_VERTEX_STRIDE_FLOATS;
  const px = new Float64Array(vertexCount);
  const py = new Float64Array(vertexCount);
  const alt = new Float64Array(vertexCount);

  for (const block of field.blocks) {
    if (
      block.maxX * scale + offsetX < 0 ||
      block.minX * scale + offsetX > tileSize ||
      block.maxY * scale + offsetY < 0 ||
      block.minY * scale + offsetY > tileSize
    ) {
      continue;
    }

    for (let i = block.start; i < block.start + block.count; i++) {
      const o = i * PUFF_INSTANCE_STRIDE_FLOATS;
      const inst = field.instances;
      const cx = inst[o] * scale + offsetX;
      const cy = inst[o + 1] * scale + offsetY;
      const rx = inst[o + 2] * scale;
      const ry = inst[o + 3] * scale;
      if (
        cx + rx * 1.2 < 0 ||
        cx - rx * 1.2 > tileSize ||
        cy + ry * 1.2 < 0 ||
        cy - ry * 1.2 > tileSize
      ) {
        continue;
      }
      const lat = tileYToLat(field.originY + inst[o + 1], 0);
      const baseM = altitudeFromMercatorZ(inst[o + 4], lat);
      const topM = altitudeFromMercatorZ(inst[o + 5], lat);
      const cos = inst[o + 6];
      const sin = inst[o + 7];

      for (let v = 0; v < vertexCount; v++) {
        const t = v * PUFF_VERTEX_STRIDE_FLOATS;
        px[v] = cx + (vertices[t] * cos - vertices[t + 1] * sin) * rx;
        py[v] = cy + (vertices[t] * sin + vertices[t + 1] * cos) * ry;
        alt[v] = baseM + (topM - baseM) * vertices[t + 2];
      }
      for (let t = 0; t < indices.length; t += 3) {
        rasterizeTriangleMax(tops, tileSize, px, py, alt, indices[t], indices[t + 1], indices[t + 2]);
      }
    }
  }
  return tops;
}

function rasterizeTriangleMax(
  out: Float32Array,
  size: number,
  px: Float64Array,
  py: Float64Array,
  alt: Float64Array,
  a: number,
  b: number,
  c: number
): void {
  // Pixel centres sit at +0.5
  const x0 = Math.max(0, Math.ceil(Math.min(px[a], px[b], px[c]) - 0.5));
  const x1 = Math.min(size - 1, Math.floor(Math.max(px[a], px[b], px[c]) - 0.5));
  const y0 = Math.max(0, Math.ceil(Math.min(py[a], py[b], py[c]) - 0.5));
  const y1 = Math.min(size - 1, Math.floor(Math.max(py[a], py[b], py[c]) - 0.5));
  if (x0 > x1 || y0 > y1) return;

  const det = (py[b] - py[c]) * (px[a] - px[c]) + (px[c] - px[b]) * (py[a] - py[c]);
  if (det === 0) return;
  const waX = (py[b] - py[c]) / det;
  const waY = (px[c] - px[b]) / det;
  const wbX = (py[c] - py[a]) / det;
  const wbY = (px[a] - px[c]) / det;
  const edge = -1e-9; // Include shared edges so neighbouring triangles leave no gap

  for (let y = y0; y <= y1; y++) {
    const dy = y + 0.5 - py[c];
    const row = y * size;
    let wa = waX * (x0 + 0.5 - px[c]) + waY * dy;
    let wb = wbX * (x0 + 0.5 - px[c]) + wbY * dy;
    for (let x = x0; x <= x1; x++, wa += waX, wb += wbX) {
      const wc = 1 - wa - wb;
      if (wa < edge || wb < edge || wc < edge) continue;
      const h = wa * alt[a] + wb * alt[b] + wc * alt[c];
      if (h > out[row + x]) out[row + x] = h;
    }
  }
}

/** High-cloud cover (%) per pixel, or null when this hour has none worth showing. */
function sampleHighCloud(
  field: CloudField,
  z: number,
  x: number,
  y: number,
  size: number
): Float32Array | null {
  const { grid, highCloudPct: slice } = field;
  if (slice.every((v) => v <= 0)) return null;

  const nodes = Math.ceil(size / HIGH_CLOUD_STEP_PX) + 1;
  const coarse = new Float32Array(nodes * nodes);
  for (let r = 0; r < nodes; r++) {
    const lat = tileYToLat(y + (r * HIGH_CLOUD_STEP_PX) / size, z);
    for (let c = 0; c < nodes; c++) {
      const lng = ((x + (c * HIGH_CLOUD_STEP_PX) / size) / Math.pow(2, z)) * 360 - 180;
      coarse[r * nodes + c] = sampleSliceBicubic(slice, grid.cols, grid.rows, grid.bbox, lng, lat);
    }
  }

  const out = new Float32Array(size * size);
  for (let py = 0; py < size; py++) {
    const v = (py + 0.5) / HIGH_CLOUD_STEP_PX;
    const r = Math.min(nodes - 2, Math.floor(v));
    for (let px = 0; px < size; px++) {
      const u = (px + 0.5) / HIGH_CLOUD_STEP_PX;
      const c = Math.min(nodes - 2, Math.floor(u));
      const i = r * nodes + c;
      const top = coarse[i] + (coarse[i + 1] - coarse[i]) * (u - c);
      const bottom = coarse[i + nodes] + (coarse[i + nodes + 1] - coarse[i + nodes]) * (u - c);
      out[py * size + px] = top + (bottom - top) * (v - r);
    }
  }
  return out;
}

/** Green where the sky above the ground is open, red below high cloud, clear below a 3D cloud. */
export function renderCloudTileRgba(params: CloudTileParams): {
  rgba: Uint8ClampedArray<ArrayBuffer>;
  hasVisible: boolean;
} {
  const { field, z, x, y, tileSize = CLOUD_TILE_SIZE, groundM = null, light = null } = params;
  const rgba = new Uint8ClampedArray(tileSize * tileSize * 4);
  const [west, south, east, north] = field.grid.bbox;
  const tops = rasterizeCloudTops({ field, z, x, y, tileSize });
  const high = sampleHighCloud(field, z, x, y, tileSize);
  let hasVisible = false;

  for (let py = 0; py < tileSize; py++) {
    const lat = tileYToLat(y + (py + 0.5) / tileSize, z);
    if (lat < south || lat > north) continue;
    for (let px = 0; px < tileSize; px++) {
      const lng = ((x + (px + 0.5) / tileSize) / Math.pow(2, z)) * 360 - 180;
      if (lng < west || lng > east) continue;
      const i = py * tileSize + px;
      const below3dCloud = tops[i] > (groundM ? groundM[i] : -Infinity);
      const color = cloudGroundRgba(below3dCloud, high ? high[i] : 0);
      if (color[3] === 0) continue;
      const p = i * 4;
      const l = light ? light[i] : 1;
      // Darker away from the sun, paler towards it. The hue stays, so green never turns grey.
      const dark = Math.min(1, l);
      const pale = Math.max(0, l - 1);
      for (let k = 0; k < 3; k++) rgba[p + k] = color[k] * dark + (255 - color[k] * dark) * pale;
      rgba[p + 3] = color[3];
      hasVisible = true;
    }
  }
  return { rgba, hasVisible };
}

/** Light on the relief for each DEM pixel, from a sun in the north-west like the map's hillshade. */
export function reliefLight(dem: DemTile): Float32Array {
  const { size, elevations } = dem;
  const meters = metersPerPixelAtLat(tileYToLat(dem.y + 0.5, dem.z), dem.z, size);
  // Coarse tiles smooth the slopes away, so they are steepened to look like the detailed ones
  const steepen = RELIEF_STEEPNESS * Math.pow(1.22, Math.max(0, DEM_MAX_ZOOM - dem.z));
  const sun = [-0.5, -0.5, Math.SQRT1_2];
  const out = new Float32Array(size * size);
  for (let r = 0; r < size; r++) {
    const up = Math.max(0, r - 1);
    const down = Math.min(size - 1, r + 1);
    for (let c = 0; c < size; c++) {
      const left = Math.max(0, c - 1);
      const right = Math.min(size - 1, c + 1);
      const gx =
        ((elevations[r * size + right] - elevations[r * size + left]) / ((right - left) * meters)) *
        steepen;
      const gy =
        ((elevations[down * size + c] - elevations[up * size + c]) / ((down - up) * meters)) *
        steepen;
      const facing = (-gx * sun[0] - gy * sun[1] + sun[2]) / Math.hypot(gx, gy, 1);
      // 1 on flat ground
      const light = facing / sun[2];
      out[r * size + c] = Math.max(RELIEF_DARKEST, Math.min(RELIEF_BRIGHTEST, light));
    }
  }
  return out;
}

/** Values for every pixel of tile z/x/y, read from those of the same or a parent DEM tile. */
export function resampleDem(
  dem: Pick<DemTile, 'z' | 'x' | 'y' | 'size'>,
  values: Float32Array,
  z: number,
  x: number,
  y: number,
  tileSize: number
): Float32Array {
  const span = Math.pow(2, z - dem.z);
  const step = dem.size / (span * tileSize);
  const startX = (x / span - dem.x) * dem.size;
  const startY = (y / span - dem.y) * dem.size;
  const max = dem.size - 1;
  const out = new Float32Array(tileSize * tileSize);

  for (let py = 0; py < tileSize; py++) {
    const v = Math.max(0, Math.min(max, startY + (py + 0.5) * step - 0.5));
    const r0 = Math.floor(v);
    const r1 = Math.min(max, r0 + 1);
    for (let px = 0; px < tileSize; px++) {
      const u = Math.max(0, Math.min(max, startX + (px + 0.5) * step - 0.5));
      const c0 = Math.floor(u);
      const c1 = Math.min(max, c0 + 1);
      const e = values;
      const top = e[r0 * dem.size + c0] + (e[r0 * dem.size + c1] - e[r0 * dem.size + c0]) * (u - c0);
      const bot = e[r1 * dem.size + c0] + (e[r1 * dem.size + c1] - e[r1 * dem.size + c0]) * (u - c0);
      out[py * tileSize + px] = top + (bot - top) * (v - r0);
    }
  }
  return out;
}

interface TileGround {
  groundM: Float32Array;
  light: Float32Array;
}

/** Two megabytes each. */
const MAX_KEPT_GROUND_TILES = 32;

/** Serves the ground overlay as clouds:// tiles and owns the cloud field of the current hour. */
export class CloudOverlayManager {
  private field: CloudField | null = null;
  private version = 0;
  /** Ground altitude and light per tile, kept only while a video redraws the same view. */
  private ground: Map<string, Promise<TileGround>> | null = null;

  constructor(private readonly demCache: DemTileCache) {}

  getVersion(): number {
    return this.version;
  }

  /** Rebuilds only when the forecast or the hour changed. Camera moves never lead to a rebuild. */
  update(grid: WeatherGrid, hourIdx: number): { field: CloudField; version: number } {
    if (!this.field || this.field.grid !== grid || this.field.hourIdx !== hourIdx) {
      this.field = buildCloudField(grid, hourIdx);
      this.version += 1;
    }
    return { field: this.field, version: this.version };
  }

  /** Turn on while the view stands still and only the clouds change, to skip repeated work. */
  keepGround(on: boolean): void {
    this.ground = on ? new Map() : null;
  }

  private async loadGround(z: number, x: number, y: number, signal?: AbortSignal): Promise<TileGround> {
    const up = Math.max(0, z - DEM_MAX_ZOOM);
    const dem = await this.demCache.getTile(z - up, x >> up, y >> up, signal);
    return {
      groundM: resampleDem(dem, dem.elevations, z, x, y, CLOUD_TILE_SIZE),
      light: resampleDem(dem, reliefLight(dem), z, x, y, CLOUD_TILE_SIZE),
    };
  }

  private getGround(z: number, x: number, y: number, signal: AbortSignal): Promise<TileGround> {
    const store = this.ground;
    if (!store) return this.loadGround(z, x, y, signal);
    const key = `${z}/${x}/${y}`;
    const kept = store.get(key);
    if (kept) return kept;
    // Shared by later frames, so one frame's abort signal must not end it
    const load = this.loadGround(z, x, y);
    if (store.size < MAX_KEPT_GROUND_TILES) {
      store.set(key, load);
      load.catch(() => store.delete(key));
    }
    return load;
  }

  /** Shows a given field, such as one between two forecast hours. */
  show(field: CloudField): { field: CloudField; version: number } {
    if (this.field !== field) {
      this.field = field;
      this.version += 1;
    }
    return { field, version: this.version };
  }

  register(): void {
    addProtocol('clouds', async (params, abortController) => {
      const match = params.url.match(/^clouds:\/\/v\d+\/(\d+)\/(\d+)\/(\d+)/);
      if (!match) throw new Error(`Invalid cloud tile URL: ${params.url}`);
      return this.renderTile(
        Number(match[1]),
        Number(match[2]),
        Number(match[3]),
        abortController.signal
      );
    });
  }

  private async renderTile(
    z: number,
    x: number,
    y: number,
    signal: AbortSignal
  ): Promise<{ data: MapLibreTileData }> {
    if (signal.aborted) throw createAbortError();
    const field = this.field;
    if (!field) return EMPTY_TILE_RESPONSE();

    let groundM: Float32Array | null = null;
    let light: Float32Array | null = null;
    try {
      ({ groundM, light } = await this.getGround(z, x, y, signal));
    } catch (err) {
      if (signal.aborted) throw err;
      // No ground data: the overlay stays usable and treats every cloud as above the ground
    }

    const { rgba, hasVisible } = renderCloudTileRgba({ field, z, x, y, groundM, light });
    if (signal.aborted) throw createAbortError();
    if (!hasVisible) return EMPTY_TILE_RESPONSE();
    return rgbaToMapLibreTile(rgba, CLOUD_TILE_SIZE, CLOUD_TILE_SIZE, signal);
  }
}
