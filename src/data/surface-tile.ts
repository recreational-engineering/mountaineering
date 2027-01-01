import {
  groundTempToRgba,
  SNOW_HEIGHT_STOPS,
  snowHeightToRgba,
  snowQualityToRgba,
  newSnowToRgba,
  precipSkyToRgba,
  RAIN_STOPS,
  SKY_STOPS,
  SNOW_STOPS,
  stopsToRgba,
  TEMP_STOPS,
  windSpeedToRgba,
  type PrecipSky,
  type Rgba,
} from '../config/scales';
import { metersPerPixelAtLat, tileYToLat, type DemTile } from './dem';
import {
  DAY_STEPS,
  LAPSE_C_PER_M,
  type SurfaceLayerId,
  type SurfaceWeatherStore,
} from './surface-weather';

export const SURFACE_TILE_SIZE = 256;
/** At zoom 15 a 256 px tile resolves ~3 m, the detail of the 512 px zoom 14 terrain. */
export const SURFACE_MAX_ZOOM = 15;
const DEM_MAX_ZOOM = 14;
/** Forecast points are ~1 km apart or more, so evaluating the field every ~125 m loses nothing. */
const FIELD_SPACING_M = 125;
/** Distance over which terrain is judged windward, sheltered, ridge or hollow. */
export const WIND_TERRAIN_SCALE_M = 150;
/** Every how many pixels the legend looks for the lowest and highest value. */
const STATS_STEP = 4;
/** Blocks per tile edge for the min/max shown in the legend. */
export const STATS_BLOCKS = 8;

export const needsTerrain = (layer: SurfaceLayerId): boolean => layer === 'temp' || layer === 'wind';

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
  if (!needsTerrain(layer)) return null;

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

/** Distance in pixels to the terrain that a pixel is compared with. */
export function windReachPixels(t: TerrainWindow): number {
  return Math.min(t.halo, Math.max(1, Math.round(WIND_TERRAIN_SCALE_M / t.metersPerPixel)));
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
  const d = windReachPixels(t);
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

export interface ColorTable {
  min: number;
  scale: number;
  rgba: Uint8ClampedArray;
}

export const COLOR_TABLE_SIZE = 4096;

function buildTable(min: number, max: number, colorFn: (v: number) => Rgba): ColorTable {
  const rgba = new Uint8ClampedArray(COLOR_TABLE_SIZE * 4);
  for (let i = 0; i < COLOR_TABLE_SIZE; i++) {
    rgba.set(colorFn(min + ((max - min) * i) / (COLOR_TABLE_SIZE - 1)), i * 4);
  }
  return { min, scale: (COLOR_TABLE_SIZE - 1) / (max - min), rgba };
}

/** Tables only the precipitation layer needs besides its rain colors. Same order as in the shader. */
export const SNOW_TABLE = buildTable(0, 20, (v) => stopsToRgba(v, SNOW_STOPS));
export const SKY_TABLE = buildTable(0, 100, (v) => stopsToRgba(v, SKY_STOPS));

const NEW_SNOW_TABLE = buildTable(0, 100, newSnowToRgba);
export const COLOR_TABLES: Record<SurfaceLayerId, ColorTable> = {
  temp: buildTable(TEMP_STOPS[0].value, TEMP_STOPS[TEMP_STOPS.length - 1].value, groundTempToRgba),
  wind: buildTable(0, 100, windSpeedToRgba),
  precip: buildTable(0, 20, (v) => stopsToRgba(v, RAIN_STOPS)),
  'snow-height': buildTable(0, SNOW_HEIGHT_STOPS[SNOW_HEIGHT_STOPS.length - 1].value, snowHeightToRgba),
  'snow-quality': buildTable(0, 100, snowQualityToRgba),
  'new-snow-24': NEW_SNOW_TABLE,
  'new-snow-72': NEW_SNOW_TABLE,
};

/**
 * The forecast of one tile for a whole day, on a mesh of points `fieldStep` pixels apart. All that is
 * left to do for a moment of the day is to blend two steps and add the terrain, see `surfaceValueAt`.
 */
export interface SurfaceDay {
  layer: SurfaceLayerId;
  date: string;
  size: number;
  fieldStep: number;
  /** Mesh points per edge. */
  pts: number;
  /** Per step, then row, then column. NaN where there is no forecast. */
  values: Float32Array;
  /** East and north part of where the wind comes from, in the same order. Only for wind. */
  windFrom: Float32Array | null;
  /** Cloud cover (%), snow (mm of water per hour) and lightning (0 to 1). Only for precipitation. */
  sky: Float32Array | null;
}

const SKY_FIELDS = ['cloud', 'snow', 'lightning'] as const;

export function buildSurfaceDay(params: {
  layer: SurfaceLayerId;
  z: number;
  x: number;
  y: number;
  date: string;
  store: Pick<SurfaceWeatherStore, 'daySampler'>;
  size?: number;
}): SurfaceDay {
  const { layer, z, x, y, date, store, size = SURFACE_TILE_SIZE } = params;
  const metersPerPixel = metersPerPixelAtLat(tileYToLat(y + 0.5, z), z, size);
  // The snow ends abruptly at the edge of bare ground. A wider mesh would move that edge by more than a pixel.
  const finestStep = layer === 'snow-quality' ? 2 : 4;
  const fieldStep = Math.max(
    finestStep,
    Math.min(32, 2 ** Math.floor(Math.log2(FIELD_SPACING_M / metersPerPixel)))
  );
  const pts = Math.ceil(size / fieldStep) + 1;
  const values = new Float32Array(pts * pts * DAY_STEPS);
  const windFrom = layer === 'wind' ? new Float32Array(pts * pts * DAY_STEPS * 2) : null;
  const sampler = store.daySampler(layer, date);
  const sky = layer === 'precip' ? new Float32Array(pts * pts * DAY_STEPS * SKY_FIELDS.length) : null;
  const skySamplers = sky && SKY_FIELDS.map((field) => store.daySampler(field, date));
  const n = 2 ** z;
  for (let j = 0; j < pts; j++) {
    const lat = tileYToLat(y + (j * fieldStep) / size, z);
    for (let i = 0; i < pts; i++) {
      const lng = ((x + (i * fieldStep) / size) / n) * 360 - 180;
      const day = sampler.values(lng, lat);
      const wind = windFrom && sampler.windFrom(lng, lat);
      const skyDays = skySamplers?.map((s) => s.values(lng, lat));
      for (let h = 0; h < DAY_STEPS; h++) {
        const at = (h * pts + j) * pts + i;
        values[at] = day[h];
        if (windFrom && wind) {
          windFrom[at * 2] = wind[h * 2];
          windFrom[at * 2 + 1] = wind[h * 2 + 1];
        }
        if (sky && skyDays) {
          for (let k = 0; k < SKY_FIELDS.length; k++) sky[at * SKY_FIELDS.length + k] = skyDays[k][h];
        }
      }
    }
  }
  return { layer, date, size, fieldStep, pts, values, windFrom, sky };
}

/** Position in a day (0 to 24 hours) of a time ("YYYY-MM-DDTHH:MM", with seconds or not). */
export function hourOfDay(time: string): number {
  return Number(time.slice(11, 13)) + Number(time.slice(14, 16)) / 60 + (Number(time.slice(17, 19)) || 0) / 3600;
}

/** Blends one part of a day's mesh in space and time. */
function blendDay(day: SurfaceDay, data: Float32Array, parts: number, part: number, hour: number, px: number, py: number): number {
  const { fieldStep, pts } = day;
  const h0 = Math.floor(hour);
  const t = hour - h0;
  const fi = (px + 0.5) / fieldStep;
  const fj = (py + 0.5) / fieldStep;
  const i0 = Math.floor(fi);
  const j0 = Math.floor(fj);
  const tx = fi - i0;
  const ty = fj - j0;
  const read = (h: number) => {
    const a = (h * pts + j0) * pts + i0;
    const v = (point: number) => data[point * parts + part];
    return (v(a) * (1 - tx) + v(a + 1) * tx) * (1 - ty) + (v(a + pts) * (1 - tx) + v(a + pts + 1) * tx) * ty;
  };
  return t === 0 ? read(h0) : read(h0) * (1 - t) + read(h0 + 1) * t;
}

export function precipSkyAt(day: SurfaceDay, hour: number, px: number, py: number): PrecipSky {
  const sky = (part: number) => blendDay(day, day.sky!, SKY_FIELDS.length, part, hour, px, py);
  return {
    mmh: blendDay(day, day.values, 1, 0, hour, px, py),
    cloudPct: sky(0),
    snowMmh: sky(1),
    lightning: sky(2),
  };
}

/** Color of a precipitation pixel. The shader in `surface-ground-layer.ts` does the same. */
export function precipColorAt(day: SurfaceDay, hour: number, px: number, py: number): Rgba {
  return precipSkyToRgba(precipSkyAt(day, hour, px, py));
}

/** Direction the wind comes from at a pixel, before the terrain; NaN where there is no forecast. */
export function windFromDegAt(day: SurfaceDay, hour: number, px: number, py: number): number {
  if (!day.windFrom) return NaN;
  const part = (k: number) => blendDay(day, day.windFrom!, 2, k, hour, px, py);
  return (Math.atan2(part(0), part(1)) * 180) / Math.PI;
}

/**
 * Shown value (degC, km/h or mm/h) of a pixel at a moment of the day; NaN where there is no forecast.
 * The shader in `surface-ground-layer.ts` uses the same formula. Keep the two alike.
 */
export function surfaceValueAt(
  day: SurfaceDay,
  terrain: TerrainWindow | null,
  hour: number,
  px: number,
  py: number
): number {
  const { layer, values, windFrom } = day;
  const v = blendDay(day, values, 1, 0, hour, px, py);
  if (layer === 'temp') {
    if (!terrain) return NaN;
    return v - LAPSE_C_PER_M * terrain.elevations[(py + terrain.halo) * (terrain.size + 2 * terrain.halo) + px + terrain.halo];
  }
  if (!windFrom || !terrain) return v;
  const deg = windFromDegAt(day, hour, px, py);
  return Number.isNaN(deg) ? v : v * windTerrainFactor(terrain, px, py, deg);
}

export interface SurfaceRange {
  /** Min and max per block (STATS_BLOCKS x STATS_BLOCKS), row-major from the north-west. */
  blockMin: Float32Array;
  blockMax: Float32Array;
}

/** The lowest and highest values in each part of a tile. */
export function surfaceRange(
  day: SurfaceDay,
  terrain: TerrainWindow | null,
  hour: number,
  step = STATS_STEP
): SurfaceRange {
  const blockMin = new Float32Array(STATS_BLOCKS * STATS_BLOCKS).fill(Infinity);
  const blockMax = new Float32Array(STATS_BLOCKS * STATS_BLOCKS).fill(-Infinity);
  for (let py = 0; py < day.size; py += step) {
    for (let px = 0; px < day.size; px += step) {
      const v = surfaceValueAt(day, terrain, hour, px, py);
      if (Number.isNaN(v)) continue;
      const b =
        Math.floor((py * STATS_BLOCKS) / day.size) * STATS_BLOCKS + Math.floor((px * STATS_BLOCKS) / day.size);
      if (v < blockMin[b]) blockMin[b] = v;
      if (v > blockMax[b]) blockMax[b] = v;
    }
  }
  return { blockMin, blockMax };
}

export interface SurfaceTile {
  rgba: Uint8ClampedArray<ArrayBuffer>;
  /** Shown value per pixel; NaN where there is no forecast. */
  values: Float32Array;
}

/** One Web Mercator tile the way the GPU draws it. The tests check accuracy and detail on it. */
export function renderSurfaceTile(params: {
  layer: SurfaceLayerId;
  z: number;
  x: number;
  y: number;
  time: string;
  store: Pick<SurfaceWeatherStore, 'daySampler'>;
  terrain: TerrainWindow | null;
}): SurfaceTile {
  const { time, terrain, ...tile } = params;
  const day = buildSurfaceDay({ ...tile, date: time.slice(0, 10) });
  const hour = hourOfDay(time);
  const { size } = day;
  const table = COLOR_TABLES[params.layer];
  const rgba = new Uint8ClampedArray(size * size * 4);
  const values = new Float32Array(size * size);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const p = py * size + px;
      const v = (values[p] = surfaceValueAt(day, terrain, hour, px, py));
      if (Number.isNaN(v)) continue;
      if (day.sky) {
        rgba.set(precipColorAt(day, hour, px, py), p * 4);
        continue;
      }
      const c = Math.max(0, Math.min(COLOR_TABLE_SIZE - 1, Math.round((v - table.min) * table.scale))) * 4;
      rgba.set(table.rgba.subarray(c, c + 4), p * 4);
    }
  }
  return { rgba, values };
}
