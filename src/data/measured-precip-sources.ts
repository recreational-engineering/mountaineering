import { ALPS_WEATHER_BBOX } from '../config/alps';
import { FINEST_LEVEL, LATTICE_COLS, LATTICE_ROWS } from './lattice';

/**
 * Where measured precipitation comes from: radar corrected by rain gauges, 1 km, one sum per hour.
 * MeteoSwiss (CombiPrecip) is used in Switzerland and GeoSphere Austria (INCA) in Austria.
 */

export type PrecipSourceId = 'meteoswiss' | 'geosphere';

/** A piece of the lattice in units of the finest level. Its edges are points of every level in use. */
interface Region {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const COARSEST = 2;
const SNAP = 1 << (FINEST_LEVEL - COARSEST);

function regionOf(west: number, south: number, east: number, north: number): Region {
  const [w, s, e, n] = ALPS_WEATHER_BBOX;
  const x = (lng: number) => ((lng - w) / (e - w)) * LATTICE_COLS;
  const y = (lat: number) => ((lat - s) / (n - s)) * LATTICE_ROWS;
  return {
    x0: Math.max(0, Math.floor(x(west) / SNAP) * SNAP),
    y0: Math.max(0, Math.floor(y(south) / SNAP) * SNAP),
    x1: Math.min(LATTICE_COLS, Math.ceil(x(east) / SNAP) * SNAP),
    y1: Math.min(LATTICE_ROWS, Math.ceil(y(north) / SNAP) * SNAP),
  };
}

type Ring = Array<[number, number]>;

const SWITZERLAND: Ring = [
  [5.96, 46.13], [6.1, 46.55], [6.45, 46.95], [6.85, 47.17], [7.0, 47.45], [7.55, 47.6], [8.4, 47.6],
  [8.6, 47.8], [9.2, 47.65], [9.6, 47.45], [9.53, 47.1], [9.9, 46.95], [10.45, 46.95], [10.45, 46.55],
  [10.1, 46.25], [9.55, 46.32], [9.3, 46.45], [9.05, 45.85], [8.8, 46.08], [8.45, 46.3], [8.1, 46.15],
  [7.9, 45.95], [7.1, 45.88], [6.8, 46.05], [6.78, 46.38], [6.3, 46.3],
];

const AUSTRIA: Ring = [
  [9.55, 47.53], [9.6, 47.08], [10.2, 46.87], [10.5, 46.85], [11.1, 46.8], [11.4, 46.97], [12.15, 47.03],
  [12.4, 46.68], [13.7, 46.52], [14.5, 46.4], [15.0, 46.62], [16.0, 46.68], [16.1, 47.0], [16.5, 47.4],
  [17.1, 47.75], [17.05, 48.1], [16.9, 48.7], [15.0, 49.0], [13.8, 48.75], [13.4, 48.4], [12.8, 48.15],
  [13.0, 47.7], [12.2, 47.65], [11.4, 47.5], [10.5, 47.4], [10.2, 47.3], [9.95, 47.55],
];

/** Mountains hide the south of the Carnic Alps from every radar that GeoSphere uses. */
const HIDDEN_FRIULI: Ring = [[12.1, 46.42], [12.95, 46.35], [12.95, 45.7], [12.1, 45.7]];

const KM_PER_DEG_LAT = 111.2;
const KM_PER_DEG_LNG = 76.2;

/** Distance to an area in km, 0 inside. */
export function kmOutside(ring: Ring, lng: number, lat: number): number {
  let inside = false;
  let best = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[j];
    const [bx, by] = ring[i];
    if (ay > lat !== by > lat && lng < ((bx - ax) * (lat - ay)) / (by - ay) + ax) inside = !inside;
    const dx = (bx - ax) * KM_PER_DEG_LNG;
    const dy = (by - ay) * KM_PER_DEG_LAT;
    const px = (lng - ax) * KM_PER_DEG_LNG;
    const py = (lat - ay) * KM_PER_DEG_LAT;
    const t = Math.max(0, Math.min(1, (px * dx + py * dy) / (dx * dx + dy * dy)));
    best = Math.min(best, Math.hypot(px - t * dx, py - t * dy));
  }
  return inside ? 0 : best;
}

/** 1 up to a distance, then falling smoothly to 0. */
function fadeOut(km: number, fullKm: number, endKm: number): number {
  const t = Math.max(0, Math.min(1, (endKm - km) / (endKm - fullKm)));
  return t * t * (3 - 2 * t);
}

export interface PrecipSource {
  region: Region;
  /**
   * How much the measurement counts at a place against the forecast. Mountains hide the
   * precipitation behind them from the radar, and far from the gauges nothing corrects that.
   */
  trust(lng: number, lat: number): number;
  /** A place on the map projection of the source's grid, in m. */
  project(lng: number, lat: number): [number, number];
}

export const PRECIP_SOURCES: Record<PrecipSourceId, PrecipSource> = {
  meteoswiss: {
    region: regionOf(5.5, 45.55, 10.85, 48.1),
    // Compared with gauges in Vorarlberg and Tyrol, it is no better than the forecast there
    trust: (lng, lat) => fadeOut(kmOutside(SWITZERLAND, lng, lat), 0, 25),
    /** LV95, by the approximate formulas of swisstopo. */
    project: (lng, lat) => {
      const p = (lat * 3600 - 169028.66) / 1e4;
      const l = (lng * 3600 - 26782.5) / 1e4;
      return [
        2600072.37 + 211455.93 * l - 10938.51 * l * p - 0.36 * l * p * p - 44.54 * l ** 3,
        1200147.07 + 308807.95 * p + 3745.25 * l * l + 76.63 * p * p - 194.56 * l * l * p + 119.79 * p ** 3,
      ];
    },
  },
  geosphere: {
    region: regionOf(8.7, 45.8, 17.5, 48.5),
    // At gauges in Bavaria it shows more and more too much with the distance from Austria. Of several
    // ways to fade out, this one was among the closest to them, and 16 % closer than the forecast.
    trust: (lng, lat) =>
      fadeOut(kmOutside(AUSTRIA, lng, lat), 0, 50) * (1 - fadeOut(kmOutside(HIDDEN_FRIULI, lng, lat), 0, 20)),
    project: austriaLambert,
  },
};

/** MGI / Austria Lambert (EPSG:31287), right to about 50 m. */
function austriaLambert(lng: number, lat: number): [number, number] {
  const { n, f, r0 } = LAMBERT;
  const r = f * isometric((lat * Math.PI) / 180) ** n;
  const turn = n * (((lng - 40 / 3) * Math.PI) / 180);
  // The last numbers are the mean shift between both geodetic systems
  return [400_000 + r * Math.sin(turn) + 35, 400_000 + r0 - r * Math.cos(turn) + 57];
}

const BESSEL_M = 6377397.155;
const BESSEL_E = 0.0816968312;

function isometric(phi: number): number {
  const s = BESSEL_E * Math.sin(phi);
  return Math.tan(Math.PI / 4 - phi / 2) / ((1 - s) / (1 + s)) ** (BESSEL_E / 2);
}

const LAMBERT = (() => {
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const m = (phi: number) => Math.cos(phi) / Math.sqrt(1 - (BESSEL_E * Math.sin(phi)) ** 2);
  const [a, b] = [rad(46), rad(49)];
  const n = Math.log(m(a) / m(b)) / Math.log(isometric(a) / isometric(b));
  const f = (BESSEL_M * m(a)) / (n * isometric(a) ** n);
  return { n, f, r0: f * isometric(rad(47.5)) ** n };
})();

/**
 * Shares of both sources at a place, in the order of `PRECIP_SOURCES`. Their sum is at most 1, the
 * rest is forecast. They change smoothly, so nothing jumps at a border.
 */
export function trustAt(lng: number, lat: number): Record<PrecipSourceId, number> {
  const a = PRECIP_SOURCES.meteoswiss.trust(lng, lat);
  const b = PRECIP_SOURCES.geosphere.trust(lng, lat);
  if (a === 0 || b === 0) return { meteoswiss: a, geosphere: b };
  const scale = Math.max(a, b) / (a * a + b * b);
  return { meteoswiss: a * a * scale, geosphere: b * b * scale };
}

/** Whether a view (west, south, east, north) shows some of the area that a source covers. */
export function isSourceInView(id: PrecipSourceId, [west, south, east, north]: [number, number, number, number]): boolean {
  const { x0, y0, x1, y1 } = PRECIP_SOURCES[id].region;
  const [w, s, e, n] = ALPS_WEATHER_BBOX;
  const lng = (x: number) => w + ((e - w) * x) / LATTICE_COLS;
  const lat = (y: number) => s + ((n - s) * y) / LATTICE_ROWS;
  return west < lng(x1) && east > lng(x0) && south < lat(y1) && north > lat(y0);
}

/** One grid of a file: values in mm, NaN or below 0 where nothing was measured. */
export interface PrecipGrid {
  values: ArrayLike<number>;
  /** Index of the first value of this grid. */
  offset: number;
  cols: number;
  rows: number;
  /** Centre of the first value and the steps to the next column and row, in m. */
  x: number;
  y: number;
  dx: number;
  dy: number;
  /** What a value of 1 stands for, in mm. */
  unit: number;
}

/** Levels of a picture from the finest to the coarsest, with the index of their first value. */
function levelsOf({ x0, y0, x1, y1 }: Region) {
  const levels: Array<{ step: number; cols: number; rows: number; start: number }> = [];
  let start = 0;
  for (let level = FINEST_LEVEL; level >= COARSEST; level--) {
    const step = 1 << (FINEST_LEVEL - level);
    const cols = (x1 - x0) / step + 1;
    const rows = (y1 - y0) / step + 1;
    levels.push({ step, cols, rows, start });
    start += cols * rows;
  }
  return { levels, size: start };
}

/** One byte per point: 0 is unknown, then steps of 0.1 mm up to 10 mm and of 0.5 mm above. */
const codeOf = (mm: number) =>
  Number.isNaN(mm) ? 0 : Math.min(255, 1 + Math.round(mm <= 10 ? mm * 10 : 100 + (mm - 10) * 2));
const MM = Float32Array.from({ length: 256 }, (_, c) => (c === 0 ? NaN : c <= 101 ? (c - 1) / 10 : 10 + (c - 101) / 2));

/** The sum of one hour on the lattice: the finest level first, then the means of it for every coarser one. */
export type PrecipPicture = Uint8Array;

export function precipPictureOf(id: PrecipSourceId, grid: PrecipGrid): PrecipPicture {
  const { region, project } = PRECIP_SOURCES[id];
  const { levels, size } = levelsOf(region);
  const [w, s, e, n] = ALPS_WEATHER_BBOX;
  const out = new Uint8Array(size);
  const read = (col: number, row: number) => {
    if (col < 0 || row < 0 || col >= grid.cols || row >= grid.rows) return NaN;
    const v = grid.values[grid.offset + row * grid.cols + col];
    return v >= 0 ? v * grid.unit : NaN;
  };
  let { cols, rows } = levels[0];
  let fine = new Float32Array(cols * rows);
  for (let j = 0; j < rows; j++) {
    const lat = s + ((n - s) * (region.y0 + j)) / LATTICE_ROWS;
    for (let i = 0; i < cols; i++) {
      const [px, py] = project(w + ((e - w) * (region.x0 + i)) / LATTICE_COLS, lat);
      const gx = (px - grid.x) / grid.dx;
      const gy = (py - grid.y) / grid.dy;
      const c = Math.floor(gx);
      const r = Math.floor(gy);
      const tx = gx - c;
      const ty = gy - r;
      fine[j * cols + i] =
        (read(c, r) * (1 - tx) + read(c + 1, r) * tx) * (1 - ty) +
        (read(c, r + 1) * (1 - tx) + read(c + 1, r + 1) * tx) * ty;
    }
  }
  for (const level of levels) {
    if (level.step > 1) {
      // The same weights as in scripts/build-forecast-files.py, so that zooming treats both alike
      const coarse = new Float32Array(level.cols * level.rows);
      for (let j = 0; j < level.rows; j++) {
        for (let i = 0; i < level.cols; i++) {
          let sum = 0;
          let weight = 0;
          for (let dj = -1; dj <= 1; dj++) {
            for (let di = -1; di <= 1; di++) {
              const c = i * 2 + di;
              const r = j * 2 + dj;
              if (c < 0 || r < 0 || c >= cols || r >= rows) continue;
              const v = fine[r * cols + c];
              if (Number.isNaN(v)) continue;
              const k = (2 - Math.abs(di)) * (2 - Math.abs(dj));
              sum += v * k;
              weight += k;
            }
          }
          coarse[j * level.cols + i] = weight > 0 ? sum / weight : NaN;
        }
      }
      fine = coarse;
      ({ cols, rows } = level);
    }
    for (let i = 0; i < fine.length; i++) out[level.start + i] = codeOf(fine[i]);
  }
  return out;
}

const LAYOUTS = {
  meteoswiss: levelsOf(PRECIP_SOURCES.meteoswiss.region),
  geosphere: levelsOf(PRECIP_SOURCES.geosphere.region),
};

/** Bytes of a picture, to tell stored ones of another layout. */
export const pictureSize = (id: PrecipSourceId) => LAYOUTS[id].size;

/** Index in a picture of a lattice point (in units of the finest level), or -1 outside. */
export function pictureIndex(id: PrecipSourceId, level: number, x: number, y: number): number {
  const { x0, y0, x1, y1 } = PRECIP_SOURCES[id].region;
  if (x < x0 || y < y0 || x > x1 || y > y1 || level < COARSEST) return -1;
  const { step, cols, start } = LAYOUTS[id].levels[FINEST_LEVEL - level];
  return start + ((y - y0) / step) * cols + (x - x0) / step;
}

export const mmOfCode = (code: number) => MM[code];
