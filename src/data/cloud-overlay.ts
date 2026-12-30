import { addProtocol } from 'maplibre-gl';
import { ALPS_WEATHER_BBOX } from '../config/alps';
import { CLOUD_ABOVE_RED_RGBA, CLOUD_CLEAR_GREEN_RGBA } from '../config/scales';
import {
  CLOUD_ORIGIN_X,
  CLOUD_ORIGIN_Y,
  EDGE_DETAIL_MIN_ZOOM,
  lookUpRow,
} from '../map/cloud-3d-geometry';
import {
  createAbortError,
  EMPTY_TILE_RESPONSE,
  rgbaToMapLibreTile,
  type MapLibreTileData,
} from '../utils/tile-image';
import type { CloudField } from './cloud-field';
import { metersPerPixelAtLat, tileYToLat, type DemTile, type DemTileCache } from './dem';

export const CLOUD_TILE_SIZE = 512;
/** Deepest zoom with its own tiles. Keeps the edge of the green sharp when zoomed right in. */
export const CLOUD_TILE_MAX_ZOOM = 16;
const DEM_MAX_ZOOM = 14;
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

/** Red where any cloud is vertically above the ground, at whatever altitude, otherwise green. */
export function renderCloudTileRgba(params: CloudTileParams): {
  rgba: Uint8ClampedArray<ArrayBuffer>;
  hasVisible: boolean;
} {
  const { field, z, x, y, tileSize = CLOUD_TILE_SIZE, groundM = null, light = null } = params;
  const rgba = new Uint8ClampedArray(tileSize * tileSize * 4);
  const [west, south, east, north] = ALPS_WEATHER_BBOX;
  const step = 1 / (Math.pow(2, z) * tileSize);
  const covered = new Uint8Array(tileSize);
  const startX = (x * tileSize + 0.5) * step;
  let hasVisible = false;

  for (let py = 0; py < tileSize; py++) {
    const mercY = (y * tileSize + py + 0.5) * step;
    const lat = tileYToLat(mercY, 0);
    if (lat < south || lat > north) continue;
    const row = py * tileSize;
    lookUpRow(
      field,
      startX - CLOUD_ORIGIN_X,
      step,
      mercY - CLOUD_ORIGIN_Y,
      tileSize,
      z >= EDGE_DETAIL_MIN_ZOOM,
      groundM ? groundM.subarray(row, row + tileSize) : null,
      covered
    );
    for (let px = 0; px < tileSize; px++) {
      const lng = (startX + px * step) * 360 - 180;
      if (lng < west || lng > east) continue;
      const color = covered[px] ? CLOUD_ABOVE_RED_RGBA : CLOUD_CLEAR_GREEN_RGBA;
      const p = (row + px) * 4;
      const l = light ? light[row + px] : 1;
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

/** Serves the ground overlay as clouds:// tiles and holds the clouds that are shown. */
export class CloudOverlayManager {
  private field: CloudField | null = null;
  private version = 0;
  /** Ground altitude and light per tile, kept only while a video redraws the same view. */
  private ground: Map<string, Promise<TileGround>> | null = null;

  constructor(private readonly demCache: DemTileCache) {}

  getVersion(): number {
    return this.version;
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

  /** A new version only for another field, so showing the same clouds again reloads no tile. */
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
