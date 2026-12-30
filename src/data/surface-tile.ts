import {
  groundTempToRgba,
  precipitationToRgba,
  windSpeedToRgba,
  type Rgba,
} from '../config/scales';
import { metersPerPixelAtLat, tileYToLat, type DemTile } from './dem';
import { LAPSE_C_PER_M, type SurfaceLayerId, type SurfaceWeatherStore } from './surface-weather';

export const SURFACE_TILE_SIZE = 256;
/** At zoom 15 a 256 px tile resolves ~3 m, the detail of the 512 px zoom 14 terrain. */
export const SURFACE_MAX_ZOOM = 15;
const DEM_MAX_ZOOM = 14;
/** Forecast points are ~1 km apart or more, so evaluating the field every ~250 m loses nothing. */
const FIELD_SPACING_M = 250;
const WIND_MESH_MAX_STEP = 4;
/** Distance over which terrain is judged windward, sheltered, ridge or hollow. */
const WIND_TERRAIN_SCALE_M = 150;
/** Blocks per tile edge for the min/max shown in the legend. */
export const STATS_BLOCKS = 8;

export type DemLoader = (z: number, x: number, y: number) => Promise<DemTile>;

/** Terrain heights at pixel centres of a tile, with `halo` extra pixels on each side. */
export interface TerrainWindow {
  size: number;
  halo: number;
  metersPerPixel: number;
  elevations: Float32Array;
}

function windHaloPixels(metersPerPixel: number): number {
  return Math.ceil(Math.max(1, WIND_TERRAIN_SCALE_M / metersPerPixel)) + 1;
}

/**
 * Loads terrain for a tile. Neighbouring DEM tiles fill the halo so that slopes
 * continue across tile edges. If the matching DEM zoom is missing (for example in
 * an offline pack), the next coarser ones are used instead.
 */
export async function loadTerrainWindow(
  layer: SurfaceLayerId,
  z: number,
  x: number,
  y: number,
  loadDem: DemLoader,
  size = SURFACE_TILE_SIZE
): Promise<TerrainWindow | null> {
  if (layer === 'precip') return null;

  const metersPerPixel = metersPerPixelAtLat(tileYToLat(y + 0.5, z), z, size);
  const halo = layer === 'wind' ? windHaloPixels(metersPerPixel) : 0;
  const startZoom = Math.max(0, Math.min(DEM_MAX_ZOOM, z - 1));
  let lastError: unknown = null;

  for (let demZ = startZoom; demZ >= Math.max(0, startZoom - 4); demZ--) {
    const scale = 2 ** (demZ - z);
    const cx = Math.floor((x + 0.5) * scale);
    const cy = Math.floor((y + 0.5) * scale);
    let main: DemTile;
    try {
      main = await loadDem(demZ, cx, cy);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw err;
      lastError = err;
      continue;
    }

    const max = 2 ** demZ - 1;
    const x0 = Math.floor((x - halo / size) * scale);
    const x1 = Math.floor((x + 1 + halo / size) * scale - 1e-9);
    const y0 = Math.floor((y - halo / size) * scale);
    const y1 = Math.floor((y + 1 + halo / size) * scale - 1e-9);
    const tiles = new Map<string, DemTile>([[`${cx}/${cy}`, main]]);
    const jobs: Promise<void>[] = [];
    for (let ty = Math.max(0, y0); ty <= Math.min(max, y1); ty++) {
      for (let tx = Math.max(0, x0); tx <= Math.min(max, x1); tx++) {
        if (tx === cx && ty === cy) continue;
        jobs.push(
          loadDem(demZ, tx, ty).then(
            (t) => void tiles.set(`${tx}/${ty}`, t),
            (err) => {
              if (err instanceof Error && err.name === 'AbortError') throw err;
              // A missing neighbour only flattens the outermost pixels
            }
          )
        );
      }
    }
    await Promise.all(jobs);

    const n = main.size;
    const at = (gx: number, gy: number): number => {
      const tile = tiles.get(`${Math.floor(gx / n)}/${Math.floor(gy / n)}`);
      if (tile && tile.size === n) {
        return tile.elevations[(gy - tile.y * n) * n + (gx - tile.x * n)];
      }
      const lx = Math.max(0, Math.min(n - 1, gx - cx * n));
      const ly = Math.max(0, Math.min(n - 1, gy - cy * n));
      return main.elevations[ly * n + lx];
    };

    const width = size + halo * 2;
    const elevations = new Float32Array(width * width);
    for (let py = 0; py < width; py++) {
      const gy = (y + (py - halo + 0.5) / size) * scale * n - 0.5;
      const gy0 = Math.floor(gy + 1e-6);
      const fy = Math.max(0, gy - gy0);
      for (let px = 0; px < width; px++) {
        const gx = (x + (px - halo + 0.5) / size) * scale * n - 0.5;
        const gx0 = Math.floor(gx + 1e-6);
        const fx = Math.max(0, gx - gx0);
        let e = at(gx0, gy0);
        if (fx > 1e-4 || fy > 1e-4) {
          e =
            (e * (1 - fx) + at(gx0 + 1, gy0) * fx) * (1 - fy) +
            (at(gx0, gy0 + 1) * (1 - fx) + at(gx0 + 1, gy0 + 1) * fx) * fy;
        }
        elevations[py * width + px] = e;
      }
    }
    return { size, halo, metersPerPixel, elevations };
  }
  throw lastError ?? new Error(`No terrain for ${z}/${x}/${y}`);
}

/**
 * Terrain weighting of wind speed after Liston & Elder (2006), "A Meteorological
 * Distribution System for High-Resolution Terrestrial Modeling (MicroMet)":
 * 1 + 0.58 * slope in the wind direction + 0.42 * curvature, each within +-0.5.
 * Windward faces and ridges come out faster, lee faces and hollows slower, and
 * flat ground keeps the plain forecast.
 */
export function windTerrainFactor(
  t: TerrainWindow,
  px: number,
  py: number,
  windFromDeg: number
): number {
  const width = t.size + t.halo * 2;
  const d = Math.min(t.halo, Math.max(1, Math.round(WIND_TERRAIN_SCALE_M / t.metersPerPixel)));
  const cx = px + t.halo;
  const cy = py + t.halo;
  const e = (dx: number, dy: number) => t.elevations[(cy + dy * d) * width + cx + dx * d];
  const dist = d * t.metersPerPixel;

  const c = e(0, 0);
  const [n, s, w, o] = [e(0, -1), e(0, 1), e(-1, 0), e(1, 0)];
  const [nw, ne, sw, se] = [e(-1, -1), e(1, -1), e(-1, 1), e(1, 1)];

  // Rise per metre while moving with the wind (from windFromDeg)
  const rad = (windFromDeg * Math.PI) / 180;
  const riseEast = (o - w) / (2 * dist);
  const riseNorth = (n - s) / (2 * dist);
  const riseAlongWind = -(riseEast * Math.sin(rad) + riseNorth * Math.cos(rad));

  const diag = dist * Math.SQRT2;
  const curvature =
    ((c - (w + o) / 2) / (2 * dist) +
      (c - (n + s) / 2) / (2 * dist) +
      (c - (nw + se) / 2) / (2 * diag) +
      (c - (ne + sw) / 2) / (2 * diag)) /
    4;

  const half = (v: number) => Math.max(-0.5, Math.min(0.5, v));
  // Full effect at 45 degrees along the wind, and on a ridge with ~45 degree sides
  return 1 + 0.58 * half(riseAlongWind / 2) + 0.42 * half(curvature * 2);
}

interface ColorTable {
  min: number;
  scale: number;
  rgba: Uint8ClampedArray;
}

const TABLE_SIZE = 4096;

function buildTable(min: number, max: number, colorFn: (v: number) => Rgba): ColorTable {
  const rgba = new Uint8ClampedArray(TABLE_SIZE * 4);
  for (let i = 0; i < TABLE_SIZE; i++) {
    rgba.set(colorFn(min + ((max - min) * i) / (TABLE_SIZE - 1)), i * 4);
  }
  return { min, scale: (TABLE_SIZE - 1) / (max - min), rgba };
}

const COLOR_TABLES: Record<SurfaceLayerId, ColorTable> = {
  temp: buildTable(-20, 30, groundTempToRgba),
  wind: buildTable(0, 100, windSpeedToRgba),
  precip: buildTable(0, 20, precipitationToRgba),
};

export interface SurfaceTile {
  rgba: Uint8ClampedArray<ArrayBuffer>;
  /** Shown value per pixel (degC, km/h or mm/h); NaN where there is no forecast. */
  values: Float32Array;
  /** Min and max per block (STATS_BLOCKS x STATS_BLOCKS), row-major from the north-west. */
  blockMin: Float32Array;
  blockMax: Float32Array;
  hasVisible: boolean;
}

/** Renders one Web Mercator tile from the forecast store and its terrain window. */
export function renderSurfaceTile(params: {
  layer: SurfaceLayerId;
  z: number;
  x: number;
  y: number;
  time: string;
  store: Pick<SurfaceWeatherStore, 'sample' | 'sampleWindFromDeg'>;
  terrain: TerrainWindow | null;
  size?: number;
}): SurfaceTile {
  const { layer, z, x, y, time, store, terrain, size = SURFACE_TILE_SIZE } = params;
  const metersPerPixel = metersPerPixelAtLat(tileYToLat(y + 0.5, z), z, size);
  const fieldStep = Math.max(
    4,
    Math.min(32, 2 ** Math.floor(Math.log2(FIELD_SPACING_M / metersPerPixel)))
  );
  const cells = Math.ceil(size / fieldStep);
  const pts = cells + 1;
  const field = new Float32Array(pts * pts);

  const n = 2 ** z;
  for (let j = 0; j < pts; j++) {
    const lat = tileYToLat(y + (j * fieldStep) / size, z);
    for (let i = 0; i < pts; i++) {
      const lng = ((x + (i * fieldStep) / size) / n) * 360 - 180;
      const s = store.sample(layer, lng, lat, time);
      field[j * pts + i] = s ? s.value : NaN;
    }
  }

  // Coarse zooms need every pixel; zoomed in, a few pixels are still far below 150 m
  const windStep = terrain
    ? Math.max(1, Math.min(WIND_MESH_MAX_STEP, Math.floor(75 / terrain.metersPerPixel)))
    : 1;
  let windFrom: Float32Array | null = null;
  if (layer === 'wind' && terrain) {
    windFrom = new Float32Array(pts * pts);
    for (let j = 0; j < pts; j++) {
      const lat = tileYToLat(y + (j * fieldStep) / size, z);
      for (let i = 0; i < pts; i++) {
        const lng = ((x + (i * fieldStep) / size) / n) * 360 - 180;
        windFrom[j * pts + i] = store.sampleWindFromDeg(lng, lat, time) ?? NaN;
      }
    }
  }

  const rgba = new Uint8ClampedArray(size * size * 4);
  const values = new Float32Array(size * size);
  const blockMin = new Float32Array(STATS_BLOCKS * STATS_BLOCKS).fill(Infinity);
  const blockMax = new Float32Array(STATS_BLOCKS * STATS_BLOCKS).fill(-Infinity);
  const table = COLOR_TABLES[layer];
  let hasVisible = false;

  // Wind weighting on its own mesh, interpolated between mesh points
  let windMesh: Float32Array | null = null;
  const meshPts = Math.floor((size - 1) / windStep) + 2;
  if (windFrom && terrain) {
    windMesh = new Float32Array(meshPts * meshPts);
    for (let j = 0; j < meshPts; j++) {
      const py = Math.min(size - 1, j * windStep);
      for (let i = 0; i < meshPts; i++) {
        const px = Math.min(size - 1, i * windStep);
        const from =
          windFrom[Math.round(py / fieldStep) * pts + Math.round(px / fieldStep)];
        windMesh[j * meshPts + i] = Number.isNaN(from)
          ? 1
          : windTerrainFactor(terrain, px, py, from);
      }
    }
  }

  for (let py = 0; py < size; py++) {
    const fj = (py + 0.5) / fieldStep;
    const j0 = Math.floor(fj);
    const ty = fj - j0;
    const blockRow = Math.floor((py * STATS_BLOCKS) / size) * STATS_BLOCKS;
    for (let px = 0; px < size; px++) {
      const fi = (px + 0.5) / fieldStep;
      const i0 = Math.floor(fi);
      const tx = fi - i0;
      const a = j0 * pts + i0;
      let v =
        (field[a] * (1 - tx) + field[a + 1] * tx) * (1 - ty) +
        (field[a + pts] * (1 - tx) + field[a + pts + 1] * tx) * ty;

      if (layer === 'temp') {
        v = terrain ? v - LAPSE_C_PER_M * terrain.elevations[py * size + px] : NaN;
      } else if (windMesh) {
        const mi = Math.floor(px / windStep);
        const mj = Math.floor(py / windStep);
        const mx = px / windStep - mi;
        const my = py / windStep - mj;
        const m = mj * meshPts + mi;
        v *=
          (windMesh[m] * (1 - mx) + windMesh[m + 1] * mx) * (1 - my) +
          (windMesh[m + meshPts] * (1 - mx) + windMesh[m + meshPts + 1] * mx) * my;
      }

      const p = py * size + px;
      values[p] = v;
      if (Number.isNaN(v)) continue;

      const c = Math.max(0, Math.min(TABLE_SIZE - 1, Math.round((v - table.min) * table.scale))) * 4;
      rgba[p * 4] = table.rgba[c];
      rgba[p * 4 + 1] = table.rgba[c + 1];
      rgba[p * 4 + 2] = table.rgba[c + 2];
      rgba[p * 4 + 3] = table.rgba[c + 3];
      hasVisible = true;

      const b = blockRow + Math.floor((px * STATS_BLOCKS) / size);
      if (v < blockMin[b]) blockMin[b] = v;
      if (v > blockMax[b]) blockMax[b] = v;
    }
  }

  return { rgba, values, blockMin, blockMax, hasVisible };
}
