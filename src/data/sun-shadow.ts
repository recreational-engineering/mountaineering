import { SHADOW_RGBA, SUN_RGBA, type Rgba } from '../config/scales';
import { elevationsFromParent, metersPerPixelAtLat, tileYToLat, type DemTile } from './dem';
import { sliderTimeToUtc, sunDirection, sunPointAt, type SunPoint } from './sun';

export const SUN_TILE_SIZE = 256;
/** At zoom 15 a pixel is ~3 m, the finest terrain there is. */
export const SUN_MAX_ZOOM = 15;
const DEM_SIZE = 512;
/** Beyond this, even a high summit hides only a sun that stands lower than 4 degrees. */
export const REACH_M = 40_000;
/** No terrain is recorded there. Deep enough to hide nothing. */
const NO_GROUND = -10_000;
const EARTH_CIRCUMFERENCE_M = 40_075_016.7;
/** The ground falls away from a straight line of sight, a little less because the air bends light. */
export const CURVATURE = 0.87 / (2 * 6_371_000);
/** Half the width of the sun, over which light turns into shadow. */
export const SUN_RADIUS = 0.00465;
/** Each step towards the sun is one pixel long, and further out this share of the distance. */
export const STEP_SHARE = 0.03;
export const MAX_STEPS = 280;
/**
 * Fitted at five places in the Alps, each at 10:00, 12:00 and 14:30 on a winter day, so that coarse
 * terrain has as much shadow as the finest one. Per doubling of the pixel size and unit of slope.
 */
export const FINEST_M = 6.7;
export const HIDDEN_SHIFT = 0.035;
export const HIDDEN_SPREAD = 0.05;

type LoadDem = (z: number, x: number, y: number) => Promise<DemTile>;

interface TileId {
  z: number;
  x: number;
  y: number;
}

/** Heights in and around a tile, on the pixel grid of a zoom level. */
export interface ShadowWindow {
  z: number;
  /** First pixel on the grid of the whole world. */
  x0: number;
  y0: number;
  width: number;
  metersPerPixel: number;
  /** Used for terrain up to this far away. */
  reachM: number;
  elevations: Float32Array;
  highestM: number;
}

/** What a tile needs, near terrain first. Tiles share the windows for the terrain further away. */
export interface ShadowTerrain {
  z: number;
  x: number;
  y: number;
  windows: ShadowWindow[];
  highestM: number;
}

/** Up to this zoom the terrain is read at twice the detail of the tile, or most ridges would be missing. */
const DETAILED_UP_TO = 10;
const windowZoom = (z: number) => (z <= DETAILED_UP_TO ? z + 1 : z);
/** Levels of the terrain further away, by the level of the near one. */
const levelsAround = (z: number) => (z > 12 ? [12, 10] : z > 10 ? [10] : z === 10 ? [8] : []);

/** Pixels around the tiles of these levels: 3 km at zoom 12, else all that can throw a shadow. */
const FAR_HALO: Record<number, number> = { 12: 128, 10: 384, 8: 96 };

const pixelMeters = (z: number, y: number) => metersPerPixelAtLat(tileYToLat(y + 0.5, z), z, SUN_TILE_SIZE);

function haloFor(z: number, y: number): number {
  if (z > 12) return 64;
  if (z > 8) return 128;
  return Math.max(48, Math.min(128, Math.ceil(REACH_M / pixelMeters(z, y))));
}

/** Heights of a tile of 512 px, from the closest coarser one where it does not exist. */
async function demAt(loadDem: LoadDem, z: number, x: number, y: number): Promise<Float32Array | null> {
  for (let up = 0; up <= Math.min(5, z); up++) {
    try {
      const { elevations, size } = await loadDem(z - up, x >> up, y >> up);
      if (up === 0 && size === DEM_SIZE) return elevations;
      return elevationsFromParent(elevations, size, up, x, y, DEM_SIZE);
    } catch {
      // Try the next coarser one
    }
  }
  return null;
}

/** The terrain in and `halo` pixels around a tile, at the detail of zoom `z`, which is that of the tile or higher. */
async function loadWindow(z: number, tile: TileId, halo: number, loadDem: LoadDem): Promise<ShadowWindow> {
  const inner = SUN_TILE_SIZE * 2 ** (z - tile.z);
  const width = inner + 2 * halo;
  const x0 = tile.x * inner - halo;
  const y0 = tile.y * inner - halo;
  const elevations = new Float32Array(width * width).fill(NO_GROUND);
  let highestM = NO_GROUND;
  let hasOwn = false;
  const last = 2 ** (z - 1) - 1;
  const demTile = (g: number) => Math.max(0, Math.min(last, Math.floor(g / DEM_SIZE)));
  const jobs: Promise<void>[] = [];
  for (let ty = demTile(y0); ty <= demTile(y0 + width - 1); ty++) {
    for (let tx = demTile(x0); tx <= demTile(x0 + width - 1); tx++) {
      jobs.push(
        demAt(loadDem, z - 1, tx, ty).then((dem) => {
          if (!dem) return;
          if (tx === demTile(x0 + halo) && ty === demTile(y0 + halo)) hasOwn = true;
          const left = Math.max(x0, tx * DEM_SIZE);
          const right = Math.min(x0 + width, (tx + 1) * DEM_SIZE);
          for (let gy = Math.max(y0, ty * DEM_SIZE); gy < Math.min(y0 + width, (ty + 1) * DEM_SIZE); gy++) {
            for (let gx = left; gx < right; gx++) {
              const e = dem[(gy - ty * DEM_SIZE) * DEM_SIZE + gx - tx * DEM_SIZE];
              if (!(e > NO_GROUND)) continue;
              elevations[(gy - y0) * width + gx - x0] = e;
              if (e > highestM) highestM = e;
            }
          }
        })
      );
    }
  }
  await Promise.all(jobs);
  if (!hasOwn) throw new Error(`No terrain for ${tile.z}/${tile.x}/${tile.y}`);
  const metersPerPixel = pixelMeters(tile.z, tile.y) / 2 ** (z - tile.z);
  return { z, x0, y0, width, metersPerPixel, reachM: Math.min(REACH_M, (halo - 1) * metersPerPixel), elevations, highestM };
}

/** Loads terrain for shadows. Tiles next to each other share what lies further away. */
export class ShadowTerrainLoader {
  private readonly shared = new Map<string, Promise<ShadowWindow | null>>();

  constructor(private readonly loadDem: LoadDem) {}

  async load(z: number, x: number, y: number): Promise<ShadowTerrain> {
    const near = windowZoom(z);
    const windows = await Promise.all([
      loadWindow(near, { z, x, y }, haloFor(near, y), this.loadDem),
      ...levelsAround(near).map((level) => this.getShared(level, x >> (z - level), y >> (z - level))),
    ]);
    const found = windows.filter((w) => w !== null);
    return { z, x, y, windows: found, highestM: Math.max(...found.map((w) => w.highestM)) };
  }

  clear(): void {
    this.shared.clear();
  }

  private getShared(z: number, x: number, y: number): Promise<ShadowWindow | null> {
    const key = `${z}/${x}/${y}`;
    let job = this.shared.get(key);
    if (!job) {
      job = loadWindow(z, { z, x, y }, FAR_HALO[z], this.loadDem).catch(() => {
        this.shared.delete(key);
        return null;
      });
    }
    // Most recently used last
    this.shared.delete(key);
    this.shared.set(key, job);
    if (this.shared.size > 8) this.shared.delete(this.shared.keys().next().value!);
    return job;
  }
}

/** Height between the pixels of a window. `x` and `y` count tiles of 256 px at zoom 0, so from 0 to 1. */
function heightAt(w: ShadowWindow, x: number, y: number): number {
  const scale = 2 ** w.z * SUN_TILE_SIZE;
  const fx = Math.max(0, Math.min(w.width - 1.001, x * scale - w.x0 - 0.5));
  const fy = Math.max(0, Math.min(w.width - 1.001, y * scale - w.y0 - 0.5));
  const i = Math.floor(fx);
  const j = Math.floor(fy);
  const tx = fx - i;
  const ty = fy - j;
  const at = j * w.width + i;
  const e = w.elevations;
  return (
    (e[at] * (1 - tx) + e[at + 1] * tx) * (1 - ty) + (e[at + w.width] * (1 - tx) + e[at + w.width + 1] * tx) * ty
  );
}

const smooth = (t: number) => {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
};

/**
 * How much of the sun a place sees past the terrain, 0 to 1. Walks from the ground towards the sun and
 * keeps the smallest angle between the line of sight and the terrain. `x` and `y` as in `heightAt`.
 * The shader in `sun-ground-layer.ts` has the same steps. Keep them alike.
 */
export function sunShareAt(terrain: ShadowTerrain, x: number, y: number, sun: SunPoint): number {
  const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * y)));
  const { east, north, tanHeight } = sunDirection(sun, (x * 2 - 1) * Math.PI, lat);
  let least = Math.atan(tanHeight);
  if (least <= -SUN_RADIUS) return 0;
  const { windows, highestM } = terrain;
  const { metersPerPixel } = windows[0];
  const ground = heightAt(windows[0], x, y);
  const px = 1 / 2 ** windows[0].z / SUN_TILE_SIZE;
  const slope =
    Math.hypot(
      heightAt(windows[0], x + px, y) - heightAt(windows[0], x - px, y),
      heightAt(windows[0], x, y + px) - heightAt(windows[0], x, y - px)
    ) /
    (2 * metersPerPixel);
  // Relief that is too small for coarse terrain also throws shadows, more of them where it is steep
  const hidden = Math.max(0, Math.log2(metersPerPixel / FINEST_M)) * slope;
  const from = HIDDEN_SHIFT * hidden;
  const soft = SUN_RADIUS + HIDDEN_SPREAD * hidden;
  const perMeter = 1 / (EARTH_CIRCUMFERENCE_M * Math.cos(lat));
  let level = 0;
  let d = metersPerPixel;
  for (let i = 0; i < MAX_STEPS; i++) {
    while (level < windows.length && d > windows[level].reachM) level += 1;
    if (level === windows.length) break;
    const ray = ground + d * tanHeight + d * d * CURVATURE;
    if (ray > highestM + d * (from + soft)) break;
    const terrainM = heightAt(windows[level], x + east * d * perMeter, y - north * d * perMeter);
    least = Math.min(least, (ray - terrainM) / d);
    if (least <= from - soft) return 0;
    d += Math.max(metersPerPixel, d * STEP_SHARE);
  }
  return smooth((least - from + soft) / (2 * soft));
}

/** What the overlay draws in a pixel of a tile: the mean of four places in it. */
export function sunShareOfPixel(terrain: ShadowTerrain, px: number, py: number, sun: SunPoint): number {
  const size = 1 / 2 ** terrain.z / SUN_TILE_SIZE;
  const at = (tile: number, p: number, part: number) => (tile * SUN_TILE_SIZE + p + part) * size;
  let sum = 0;
  for (const dy of [0.25, 0.75]) {
    for (const dx of [0.25, 0.75]) sum += sunShareAt(terrain, at(terrain.x, px, dx), at(terrain.y, py, dy), sun);
  }
  return sum / 4;
}

export function sunShareToRgba(share: number): Rgba {
  return SHADOW_RGBA.map((c, i) => Math.round(c + (SUN_RGBA[i] - c) * share)) as Rgba;
}

/** Position of a place in the coordinates of `sunShareAt`. */
export function worldPosition(lng: number, lat: number): { x: number; y: number } {
  return {
    x: (lng + 180) / 360,
    y: 0.5 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / (2 * Math.PI),
  };
}

const MINUTES_APART = 5;

/** Sun and shadow at one place, the same at every zoom of the map. */
export class SunPointReader {
  private terrain: ShadowTerrain | null = null;
  private failed = false;
  private readonly at: { x: number; y: number };
  private day: { date: string; minutes: number[] } | null = null;

  constructor(lng: number, lat: number, loader: ShadowTerrainLoader, onChange: () => void) {
    this.at = worldPosition(lng, lat);
    const n = 2 ** SUN_MAX_ZOOM;
    void loader
      .load(SUN_MAX_ZOOM, Math.floor(this.at.x * n), Math.floor(this.at.y * n))
      .then(
        (terrain) => void (this.terrain = terrain),
        () => void (this.failed = true)
      )
      .then(onChange);
  }

  get isLoading(): boolean {
    return !this.terrain && !this.failed;
  }

  /** Share of the sun that is seen, or null without terrain. */
  shareAt(date: string, hour: number): number | null {
    return this.terrain && sunShareAt(this.terrain, this.at.x, this.at.y, sunPointAt(sliderTimeToUtc(date, hour)));
  }

  /** Minutes with sun in each hour of a day, for a clear sky. Null without terrain. */
  minutesOfDay(date: string): number[] | null {
    if (!this.terrain) return null;
    if (this.day?.date !== date) {
      const perHour = 60 / MINUTES_APART;
      const minutes = Array.from({ length: 24 }, (_, h) => {
        let sum = 0;
        for (let k = 0; k < perHour; k++) sum += this.shareAt(date, h + (k + 0.5) / perHour)!;
        return sum * MINUTES_APART;
      });
      this.day = { date, minutes };
    }
    return this.day.minutes;
  }
}
