import {
  computeSlopeAndAspect,
  elevationsFromParent,
  haversineMeters,
  lngLatToTilePixel,
  metersPerPixelAtLat,
  type DemTile,
  type DemTileCache,
} from '../data/dem';
import { aspectDegToSector } from '../data/slabs';
import { SLOPE_MAX_ZOOM } from '../data/slope-field';
import { WIND_TERRAIN_SCALE_M, type TerrainWindow } from '../data/surface-tile';
import type { SavedTour } from '../types';
import type { Pacer } from './pacer';
import { RULES } from './tour-rules';

/** Distance between the points at which the terrain is looked at. Longer tours get at most this many. */
const STEP_M = 25;
const MAX_POINTS = 1600;
/** Terrain for heights alone, about 13 m per pixel. */
const HEIGHT_ZOOM = 12;
/** A line with points closer than this has heights of its own. */
const DENSE_LINE_M = 150;
/** Weather is read at places at most this far apart. The forecast points are 0.9 km apart. */
const STATION_M = 500;
const MAX_STATIONS = 40;
/** Same share of steep ground as in the SLABS model. */
const STEEP_PERCENTILE = 0.85;
/** Pixels above the route are checked this far apart, and a slope that can release has a few of them. */
const ABOVE_STEP_M = 13;
const MIN_ABOVE_PIXELS = 3;

const RAD = Math.PI / 180;

export interface Slope {
  deg: number;
  elevationM: number;
  /** Share of each of the 8 aspects, from north clockwise. */
  aspects: Float32Array;
  /** Main aspect. */
  aspectDeg: number;
}

/** Ground on the route itself and beside it, and slopes above that can release onto it. */
export interface SteepPlace {
  index: number;
  near: Slope | null;
  above: Slope | null;
}

export interface TourTerrain {
  lng: Float64Array;
  lat: Float64Array;
  /** Length of the line and its height at each point. */
  points: Array<{ distanceM: number; elevation: number }>;
  stepM: number;
  topIndex: number;
  /** Points of the line at which weather and bulletins are read, and the closest of them for each point. */
  stations: number[];
  stationOf: Uint16Array;
  steep: SteepPlace[];
  /** False where the height is not known everywhere on the line. */
  hasHeights: boolean;
  /** False where terrain is missing, so that nothing can be said about slopes. */
  hasSlopes: boolean;
  /** False while tiles are missing that may still arrive. */
  isComplete: boolean;
  /** Surroundings of the top, for the wind. */
  topRelief: TerrainWindow | null;
}

/** Heights and slopes from some terrain tiles that lie next to each other. */
class DemPatch {
  private readonly size: number;
  private readonly slopes = new Map<string, { deg: Float32Array; aspect: Float32Array }>();
  private readonly tiles = new Map<string, Float32Array>();

  constructor(tiles: DemTile[], private readonly z: number) {
    // The second source has half the pixels
    this.size = Math.max(256, ...tiles.map((t) => t.size));
    for (const t of tiles) {
      const elevations = t.size === this.size ? t.elevations : elevationsFromParent(t.elevations, t.size, 0, 0, 0, this.size);
      this.tiles.set(`${t.x}/${t.y}`, elevations);
    }
  }

  pixel(lng: number, lat: number): { gx: number; gy: number; metersPerPixel: number } {
    const { x, y, px, py } = lngLatToTilePixel(lng, lat, this.z, this.size);
    return { gx: x * this.size + px, gy: y * this.size + py, metersPerPixel: metersPerPixelAtLat(lat, this.z, this.size) };
  }

  height(gx: number, gy: number): number {
    const n = this.size;
    const tile = this.tiles.get(`${Math.floor(gx / n)}/${Math.floor(gy / n)}`);
    return tile ? tile[(gy % n) * n + (gx % n)] : NaN;
  }

  slope(gx: number, gy: number, metersPerPixel: number): { deg: number; aspect: number } {
    const n = this.size;
    const key = `${Math.floor(gx / n)}/${Math.floor(gy / n)}`;
    const tile = this.tiles.get(key);
    if (!tile) return { deg: NaN, aspect: NaN };
    let known = this.slopes.get(key);
    if (!known) {
      known = { deg: new Float32Array(n * n).fill(-1), aspect: new Float32Array(n * n) };
      this.slopes.set(key, known);
    }
    const px = gx % n;
    const py = gy % n;
    const at = py * n + px;
    if (known.deg[at] === -1) {
      let grid: ArrayLike<number> = tile;
      if (px === 0 || py === 0 || px === n - 1 || py === n - 1) {
        // Neighbouring tiles continue the slope across the edge
        const centre = tile[at];
        const around = new Float32Array(9);
        for (let k = 0; k < 9; k++) {
          const h = this.height(gx - 1 + (k % 3), gy - 1 + Math.floor(k / 3));
          around[k] = Number.isNaN(h) ? centre : h;
        }
        grid = around;
      }
      const s =
        grid === tile
          ? computeSlopeAndAspect(tile, n, n, px, py, metersPerPixel)
          : computeSlopeAndAspect(grid as Float32Array, 3, 3, 1, 1, metersPerPixel);
      known.deg[at] = s.slopeDeg;
      known.aspect[at] = s.aspectDeg;
    }
    return { deg: known.deg[at], aspect: known.aspect[at] };
  }
}

/** Steep pixels put together to one slope. `degs` holds every pixel that counts for the angle. */
function slopeOf(degs: number[], aspectCounts: Float32Array, elevationM: number): Slope {
  degs.sort((a, b) => a - b);
  const total = aspectCounts.reduce((a, b) => a + b, 0);
  const main = aspectCounts.indexOf(Math.max(...aspectCounts));
  return {
    // Nothing but rock
    deg: degs[Math.floor(STEEP_PERCENTILE * (degs.length - 1))] ?? 0,
    elevationM,
    aspects: total > 0 ? aspectCounts.map((v) => v / total) : aspectCounts,
    aspectDeg: main * 45,
  };
}

/** The slope that the SLABS model takes for a point, see `sampleMsa40AndAofFromTile`. Undefined without terrain. */
function slopeBeside(dem: DemPatch, gx: number, gy: number, mpp: number): Slope | undefined {
  const reach = Math.max(1, Math.round(RULES.avalanche.besideM / mpp));
  const degs: number[] = [];
  const aspects = new Float32Array(8);
  for (let dy = -reach; dy <= reach; dy++) {
    for (let dx = -reach; dx <= reach; dx++) {
      if (dx * dx + dy * dy > reach * reach) continue;
      const { deg, aspect } = dem.slope(gx + dx, gy + dy, mpp);
      if (Number.isNaN(deg)) return undefined;
      if (deg > RULES.avalanche.rockDeg) continue;
      degs.push(deg);
      if (deg > RULES.avalanche.gentleDeg) aspects[aspectDegToSector(aspect)]++;
    }
  }
  return slopeOf(degs, aspects, dem.height(gx, gy));
}

/** Steep ground further up that faces the point and lies high enough above it to reach it. */
function slopeAbove(dem: DemPatch, gx: number, gy: number, mpp: number): Slope | null | undefined {
  const { besideM, aboveM, steepDeg, rockDeg, runoutDeg, facingDeg } = RULES.avalanche;
  const ground = dem.height(gx, gy);
  const step = Math.max(1, Math.round(ABOVE_STEP_M / mpp));
  const reach = Math.floor(aboveM / mpp / step) * step;
  const minRise = Math.tan(runoutDeg * RAD);
  const minFacing = Math.cos(facingDeg * RAD);
  const degs: number[] = [];
  const aspects = new Float32Array(8);
  let heights = 0;
  for (let dy = -reach; dy <= reach; dy += step) {
    for (let dx = -reach; dx <= reach; dx += step) {
      const distance = Math.hypot(dx, dy) * mpp;
      if (distance <= besideM || distance > aboveM) continue;
      const height = dem.height(gx + dx, gy + dy);
      if (Number.isNaN(height)) return undefined;
      if (height - ground < distance * minRise) continue;
      const { deg, aspect } = dem.slope(gx + dx, gy + dy, mpp);
      if (deg < steepDeg || deg > rockDeg) continue;
      // The way down from there against the direction to the point. Pixel rows count towards the south.
      const facing = (Math.sin(aspect * RAD) * -dx + Math.cos(aspect * RAD) * dy) / Math.hypot(dx, dy);
      if (facing < minFacing) continue;
      degs.push(deg);
      heights += height;
      aspects[aspectDegToSector(aspect)]++;
    }
  }
  return degs.length >= MIN_ABOVE_PIXELS ? slopeOf(degs, aspects, heights / degs.length) : null;
}

/** Points at equal distances on the line, with heights blended between its own points. */
function resample(tour: SavedTour) {
  const line = tour.waypoints;
  const at = new Float64Array(line.length);
  for (let i = 1; i < line.length; i++) {
    at[i] = at[i - 1] + haversineMeters(line[i - 1].lat, line[i - 1].lng, line[i].lat, line[i].lng);
  }
  const length = at[line.length - 1];
  const n = Math.max(2, Math.min(MAX_POINTS, Math.ceil(length / STEP_M) + 1));
  const stepM = length / (n - 1);
  const lng = new Float64Array(n);
  const lat = new Float64Array(n);
  const elevation = new Float64Array(n);
  for (let i = 0, k = 0; i < n; i++) {
    const d = Math.min(length, i * stepM);
    while (k < line.length - 2 && at[k + 1] < d) k++;
    const span = at[k + 1] - at[k];
    const t = span > 0 ? Math.min(1, (d - at[k]) / span) : 0;
    const mix = (a: number, b: number) => a + (b - a) * t;
    lng[i] = mix(line[k].lng, line[k + 1].lng);
    lat[i] = mix(line[k].lat, line[k + 1].lat);
    elevation[i] = mix(line[k].elevation, line[k + 1].elevation);
  }
  const hasOwnHeights =
    length / (line.length - 1) <= DENSE_LINE_M && line.every((p) => Number.isFinite(p.elevation) && p.elevation !== 0);
  return { lng, lat, elevation, stepM, hasOwnHeights };
}

const indexOfMax = (values: ArrayLike<number>) => {
  let top = 0;
  for (let i = 1; i < values.length; i++) if (values[i] > values[top]) top = i;
  return top;
};

/** Heights along a tour, and with `withSlopes` the avalanche slopes. Needs a line of at least two points. */
export async function analyseTourTerrain(
  tour: SavedTour,
  withSlopes: boolean,
  dem: Pick<DemTileCache, 'getTile'>,
  pacer: Pacer
): Promise<TourTerrain> {
  const { lng, lat, elevation, stepM, hasOwnHeights } = resample(tour);
  const n = lng.length;
  const z = withSlopes ? SLOPE_MAX_ZOOM : HEIGHT_ZOOM;

  const wanted = new Map<string, [number, number]>();
  const want = (i: number) => {
    const dLat = (WIND_TERRAIN_SCALE_M + 30) / 111_200;
    const dLng = dLat / Math.cos(lat[i] * RAD);
    for (const [a, b] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      const { x, y } = lngLatToTilePixel(lng[i] + a * dLng, lat[i] + b * dLat, z, 512);
      wanted.set(`${x}/${y}`, [x, y]);
    }
  };
  if (withSlopes || !hasOwnHeights) for (let i = 0; i < n; i++) want(i);
  else want(indexOfMax(elevation));
  const tiles = await Promise.all([...wanted.values()].map(([x, y]) => dem.getTile(z, x, y).catch(() => null)));
  const patch = new DemPatch(tiles.filter((t) => t !== null), z);
  await pacer.rest();

  let hasHeights = true;
  if (!hasOwnHeights) {
    for (let i = 0; i < n; i++) {
      const { gx, gy } = patch.pixel(lng[i], lat[i]);
      const height = patch.height(gx, gy);
      if (Number.isNaN(height)) hasHeights = false;
      else elevation[i] = height;
    }
  }

  const steep: SteepPlace[] = [];
  let hasSlopes = withSlopes;
  for (let i = 0; withSlopes && i < n; i++) {
    const { gx, gy, metersPerPixel } = patch.pixel(lng[i], lat[i]);
    const near = slopeBeside(patch, gx, gy, metersPerPixel);
    const above = near && slopeAbove(patch, gx, gy, metersPerPixel);
    if (!near || above === undefined) {
      hasSlopes = false;
      break;
    }
    const isNearSteep = near.deg >= RULES.avalanche.gentleDeg;
    if (isNearSteep || above) steep.push({ index: i, near: isNearSteep ? near : null, above });
    if (i % 10 === 0) await pacer.rest();
  }

  const topIndex = indexOfMax(elevation);
  const top = patch.pixel(lng[topIndex], lat[topIndex]);
  const d = Math.round(WIND_TERRAIN_SCALE_M / top.metersPerPixel);
  const relief = Float32Array.from({ length: 9 }, (_, k) =>
    patch.height(top.gx + ((k % 3) - 1) * d, top.gy + (Math.floor(k / 3) - 1) * d)
  );

  const apart = Math.max(1, Math.ceil(Math.max(STATION_M / Math.max(stepM, 1), n / MAX_STATIONS)));
  const stations = Array.from({ length: Math.floor((n - 1) / apart) + 1 }, (_, k) => k * apart);
  for (const i of [topIndex, n - 1]) if (!stations.includes(i)) stations.push(i);
  stations.sort((a, b) => a - b);
  const stationOf = new Uint16Array(n);
  for (let i = 0, k = 0; i < n; i++) {
    while (k < stations.length - 1 && stations[k + 1] - i <= i - stations[k]) k++;
    stationOf[i] = k;
  }

  return {
    lng,
    lat,
    points: Array.from(elevation, (e, i) => ({ distanceM: i * stepM, elevation: e })),
    stepM,
    topIndex,
    stations,
    stationOf,
    steep,
    hasHeights,
    hasSlopes,
    isComplete: hasHeights && hasSlopes === withSlopes && !tiles.includes(null),
    topRelief: relief.some(Number.isNaN) ? null : { size: 1, halo: 1, metersPerPixel: d * top.metersPerPixel, elevations: relief },
  };
}

