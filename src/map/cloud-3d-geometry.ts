import { ALPS_WEATHER_BBOX } from '../config/alps';
import {
  analyzePointCloudProfile,
  bboxContains,
  CLOUD_3D_MAX_ALT_M,
  sampleCloudProfileAt,
  type CloudDeckBand,
} from '../data/weather-grid';
import type { WeatherGrid } from '../types';

/**
 * Cloud positions sit on one fixed lattice anchored to the Alps, never to the viewport or to a
 * viewport-sized grid. Panning, tilting or zooming can therefore not move or reshape a cloud.
 */
export const CLOUD_LATTICE_STEP_LNG = 0.1;
export const CLOUD_LATTICE_STEP_LAT = 0.07;
/** Up to this coverage a deck is drawn as separate clouds. */
export const SCATTERED_MAX_PCT = 50;
/** From this coverage on a deck is drawn without gaps (about 7 of 8 parts of the sky). */
export const OVERCAST_MIN_PCT = 85;
/** Cloud radius in cells at which the clouds would cover about as much ground as forecast. */
const SCATTERED_RADIUS_CELLS = 0.55;
/** Cloud radius in cells that closes every gap, whatever the shape and turn of the clouds. */
const GAPLESS_RADIUS_CELLS = 1.35;
/** Cells per draw block side: blocks outside the view are skipped when drawing. */
const BLOCK_CELLS = 12;
/** A forecast deck thinner than this coverage is not drawn as a 3D cloud. */
export const CLOUD_MIN_COVERAGE_PCT = 12;

const EARTH_CIRCUMFERENCE_M = 40075016.68557849;

export function mercatorXfromLng(lng: number): number {
  return (180 + lng) / 360;
}

export function mercatorYfromLat(lat: number): number {
  const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
  return (
    (180 -
      (180 / Math.PI) *
        Math.log(Math.tan(Math.PI / 4 + (clamped * Math.PI) / 360))) /
    360
  );
}

export function mercatorZfromAltitude(altitudeM: number, lat: number): number {
  const circumAtLat = EARTH_CIRCUMFERENCE_M * Math.cos((lat * Math.PI) / 180);
  return altitudeM / circumAtLat;
}

export function altitudeFromMercatorZ(mercZ: number, lat: number): number {
  const circumAtLat = EARTH_CIRCUMFERENCE_M * Math.cos((lat * Math.PI) / 180);
  return mercZ * circumAtLat;
}

function hash2d(ix: number, iy: number, salt = 0): number {
  const s = Math.sin(ix * 127.1 + iy * 311.7 + salt * 74.7) * 43758.5453123;
  return s - Math.floor(s);
}

interface PuffSpec {
  offsetX: number; // fraction of cluster radius
  offsetY: number; // fraction of cluster radius
  radiusFrac: number; // fraction of cluster radius
  baseFrac: number; // 0..1 within [deck.baseM, deck.topM]
  topFrac: number; // 0..1 within [deck.baseM, deck.topM]
  wobbleSeed: number;
}

function getClusterArchetype(thicknessM: number, seed: number): PuffSpec[] {
  const rot = seed * Math.PI * 2;
  const cosR = Math.cos(rot);
  const sinR = Math.sin(rot);
  const rotPt = (x: number, y: number): [number, number] => [
    x * cosR - y * sinR,
    x * sinR + y * cosR,
  ];

  if (thicknessM < 900) {
    // Stratus / valley fog: broad overlapping flattened puffs forming a realistic cloud sheet
    const p1 = rotPt(-0.42, -0.14);
    const p2 = rotPt(0.44, 0.12);
    const p3 = rotPt(-0.1, 0.38);
    const p4 = rotPt(0.14, -0.36);
    return [
      { offsetX: 0, offsetY: 0, radiusFrac: 0.92, baseFrac: 0.0, topFrac: 1.0, wobbleSeed: seed * 11.3 },
      { offsetX: p1[0], offsetY: p1[1], radiusFrac: 0.72, baseFrac: 0.02, topFrac: 0.86, wobbleSeed: seed * 17.1 + 1.2 },
      { offsetX: p2[0], offsetY: p2[1], radiusFrac: 0.7, baseFrac: 0.04, topFrac: 0.84, wobbleSeed: seed * 23.7 + 2.4 },
      { offsetX: p3[0], offsetY: p3[1], radiusFrac: 0.64, baseFrac: 0.05, topFrac: 0.78, wobbleSeed: seed * 29.3 + 3.6 },
      { offsetX: p4[0], offsetY: p4[1], radiusFrac: 0.62, baseFrac: 0.03, topFrac: 0.8, wobbleSeed: seed * 37.9 + 4.8 },
    ];
  }

  if (thicknessM <= 1600) {
    // Stratocumulus / Alpine cumulus: rounded central dome + 4 asymmetric shoulder lobes
    const p1 = rotPt(-0.48, -0.12);
    const p2 = rotPt(0.46, 0.15);
    const p3 = rotPt(-0.14, 0.44);
    const p4 = rotPt(0.22, -0.4);
    return [
      { offsetX: 0, offsetY: 0, radiusFrac: 0.78, baseFrac: 0.04, topFrac: 1.0, wobbleSeed: seed * 13.7 },
      { offsetX: p1[0], offsetY: p1[1], radiusFrac: 0.62, baseFrac: 0.0, topFrac: 0.78, wobbleSeed: seed * 19.3 + 1.1 },
      { offsetX: p2[0], offsetY: p2[1], radiusFrac: 0.58, baseFrac: 0.0, topFrac: 0.72, wobbleSeed: seed * 25.1 + 2.3 },
      { offsetX: p3[0], offsetY: p3[1], radiusFrac: 0.55, baseFrac: 0.02, topFrac: 0.66, wobbleSeed: seed * 31.7 + 3.5 },
      { offsetX: p4[0], offsetY: p4[1], radiusFrac: 0.54, baseFrac: 0.0, topFrac: 0.62, wobbleSeed: seed * 41.9 + 4.7 },
    ];
  }

  // Towering alpine cumulus: broad base skirt + tall stacked central billowing turret
  const p1 = rotPt(-0.5, -0.16);
  const p2 = rotPt(0.48, 0.14);
  const p3 = rotPt(-0.12, 0.46);
  const p4 = rotPt(0.18, -0.42);
  const turret = rotPt(0.08, -0.05);
  return [
    { offsetX: 0, offsetY: 0, radiusFrac: 0.82, baseFrac: 0.0, topFrac: 0.76, wobbleSeed: seed * 11.9 },
    { offsetX: turret[0], offsetY: turret[1], radiusFrac: 0.56, baseFrac: 0.32, topFrac: 1.0, wobbleSeed: seed * 17.7 + 0.7 },
    { offsetX: p1[0], offsetY: p1[1], radiusFrac: 0.6, baseFrac: 0.0, topFrac: 0.64, wobbleSeed: seed * 23.3 + 1.9 },
    { offsetX: p2[0], offsetY: p2[1], radiusFrac: 0.58, baseFrac: 0.0, topFrac: 0.68, wobbleSeed: seed * 29.1 + 3.1 },
    { offsetX: p3[0], offsetY: p3[1], radiusFrac: 0.54, baseFrac: 0.02, topFrac: 0.58, wobbleSeed: seed * 37.3 + 4.3 },
    { offsetX: p4[0], offsetY: p4[1], radiusFrac: 0.52, baseFrac: 0.0, topFrac: 0.55, wobbleSeed: seed * 43.1 + 5.5 },
  ];
}

const PUFF_SEGMENTS = 12;
const PUFF_RINGS = 5; // indices 0..5 -> 6 rows including bottom and top poles
/** Row whose radius is the largest: everything above it forms the puff's upper surface. */
const WIDEST_ROW = 2;

export const PUFF_VERTEX_STRIDE_FLOATS = 6; // x, y (unit radius), h (0..1 of puff height), nx, ny, nz

export interface PuffTemplate {
  vertices: Float32Array;
  /** Full-detail triangles for close views. */
  indicesNear: Uint16Array;
  /** Fewer rows but the same outline and the same summit, for views of the whole Alps. */
  indicesFar: Uint16Array;
  /** Triangles of the upper surface only, i.e. what covers the ground when seen from above. */
  topIndicesNear: Uint16Array;
  topIndicesFar: Uint16Array;
}

function buildPuffTemplate(): PuffTemplate {
  const verts: number[] = [];
  for (let r = 0; r <= PUFF_RINGS; r++) {
    // phi from -PI/2 (bottom) to +PI/2 (top)
    const phi = -Math.PI * 0.5 + (r / PUFF_RINGS) * Math.PI;
    const isPole = r === 0 || r === PUFF_RINGS;
    const cosPhi = isPole ? 0 : Math.cos(phi);
    const sinPhi = Math.sin(phi);
    // Flat-bottomed, billowy cauliflower dome profile
    const h = sinPhi >= 0 ? 0.24 + 0.76 * Math.pow(sinPhi, 0.85) : 0.24 + 0.24 * sinPhi;
    // Slightly wider skirt near cloud base for realistic flat-bottomed cumulus silhouette
    const baseSkirt = sinPhi < 0 ? 1.0 + 0.08 * (1 + sinPhi) : 1.0;

    for (let s = 0; s < PUFF_SEGMENTS; s++) {
      const theta = (s / PUFF_SEGMENTS) * Math.PI * 2;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);
      const radial = cosPhi * baseSkirt * (1.0 + 0.09 * Math.sin(3 * theta + 0.6) * cosPhi);
      const nx = cosPhi * cosT;
      const ny = cosPhi * sinT;
      const nz = sinPhi >= 0 ? Math.max(0.12, sinPhi * 1.15) : sinPhi * 1.6;
      const len = Math.hypot(nx, ny, nz) || 1;
      verts.push(radial * cosT, radial * sinT, h, nx / len, ny / len, nz / len);
    }
  }

  const triangulate = (rows: number[]): Uint16Array => {
    const out: number[] = [];
    for (let i = 0; i + 1 < rows.length; i++) {
      for (let s = 0; s < PUFF_SEGMENTS; s++) {
        const next = (s + 1) % PUFF_SEGMENTS;
        const a = rows[i] * PUFF_SEGMENTS + s;
        const b = rows[i] * PUFF_SEGMENTS + next;
        const c = rows[i + 1] * PUFF_SEGMENTS + s;
        const d = rows[i + 1] * PUFF_SEGMENTS + next;
        // Pole rows collapse to a point, so one of the two triangles would be empty
        if (rows[i + 1] !== PUFF_RINGS) out.push(b, c, d);
        if (rows[i] !== 0) out.push(a, c, b);
      }
    }
    return new Uint16Array(out);
  };

  return {
    vertices: new Float32Array(verts),
    indicesNear: triangulate([0, 1, WIDEST_ROW, 3, 4, PUFF_RINGS]),
    indicesFar: triangulate([0, WIDEST_ROW, 4, PUFF_RINGS]),
    topIndicesNear: triangulate([WIDEST_ROW, 3, 4, PUFF_RINGS]),
    topIndicesFar: triangulate([WIDEST_ROW, 4, PUFF_RINGS]),
  };
}

/** The one puff shape. Every puff, in the 3D view and in the ground mask, is a copy of it. */
export const PUFF_TEMPLATE: PuffTemplate = buildPuffTemplate();

/**
 * One puff copy: centre x/y (Mercator, relative to the field origin), radius x/y, base z, top z,
 * cos/sin of its rotation, height within the deck at base/top (0..1), density (0..1).
 */
export const PUFF_INSTANCE_STRIDE_FLOATS = 11;

export interface CloudBlock {
  /** First puff and puff count inside `instances`. */
  start: number;
  count: number;
  /** Bounds relative to the field origin (Mercator). */
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

/** The puffs of one cloud, i.e. of one deck above one lattice cell. */
export interface CloudCluster {
  /** Position in the build order, the same for every hour. */
  cell: number;
  /** Draw block that the cell belongs to. */
  block: number;
  /** First puff and puff count inside `instances`. */
  start: number;
  count: number;
}

/** All 3D clouds of one forecast hour. Shared by the 3D layer and the green ground overlay. */
export interface CloudField {
  readonly originX: number;
  readonly originY: number;
  readonly instances: Float32Array;
  readonly puffCount: number;
  readonly cloudCount: number;
  readonly blocks: readonly CloudBlock[];
  readonly clusters: readonly CloudCluster[];
  /** Cloud cover above 4000 m (%) per grid point. */
  readonly highCloudPct: Float32Array;
  readonly grid: WeatherGrid;
  readonly hourIdx: number;
}

/**
 * 0 for scattered clouds with open sky between them, 1 for overcast. From there on neighbouring
 * clouds overlap completely, so that they form one unbroken layer along the whole valley.
 */
function overcastShare(coveragePct: number): number {
  const t = Math.max(0, Math.min(1, (coveragePct - SCATTERED_MAX_PCT) / (OVERCAST_MIN_PCT - SCATTERED_MAX_PCT)));
  return t * t * (3 - 2 * t);
}

function appendCloudCluster(
  out: number[],
  originX: number,
  originY: number,
  lng: number,
  lat: number,
  deck: CloudDeckBand,
  seed: number
): void {
  const baseM = Math.max(250, Math.min(deck.baseM, CLOUD_3D_MAX_ALT_M - 250));
  const topM = Math.min(CLOUD_3D_MAX_ALT_M, Math.max(baseM + 250, deck.topM));
  const thicknessM = topM - baseM;
  const density01 = Math.max(0.15, Math.min(1, deck.coveragePct / 100));

  // The ground share below scattered clouds matches the forecast cover, the rest stays open
  const scattered = SCATTERED_RADIUS_CELLS * Math.sqrt(density01);
  const radiusCells =
    scattered + (GAPLESS_RADIUS_CELLS - scattered) * overcastShare(deck.coveragePct);
  const centerX = mercatorXfromLng(lng) - originX;
  const centerY = mercatorYfromLat(lat) - originY;
  const radiusX = (CLOUD_LATTICE_STEP_LNG * radiusCells) / 360;
  const radiusY = Math.abs(
    mercatorYfromLat(lat + CLOUD_LATTICE_STEP_LAT * radiusCells) - mercatorYfromLat(lat)
  );

  for (const puff of getClusterArchetype(thicknessM, seed)) {
    const puffTopM = Math.min(CLOUD_3D_MAX_ALT_M, baseM + puff.topFrac * thicknessM);
    out.push(
      centerX + puff.offsetX * radiusX,
      centerY + puff.offsetY * radiusY,
      radiusX * puff.radiusFrac,
      radiusY * puff.radiusFrac,
      mercatorZfromAltitude(baseM + puff.baseFrac * thicknessM, lat),
      mercatorZfromAltitude(puffTopM, lat),
      Math.cos(puff.wobbleSeed),
      Math.sin(puff.wobbleSeed),
      puff.baseFrac,
      puff.topFrac,
      density01
    );
  }
}

export function measureBlock(instances: readonly number[], start: number, count: number): CloudBlock {
  const block: CloudBlock = {
    start,
    count,
    minX: Infinity,
    minY: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
    maxZ: 0,
  };
  for (let i = start; i < start + count; i++) {
    const o = i * PUFF_INSTANCE_STRIDE_FLOATS;
    // 1.2 covers the skirt and wobble of the puff outline
    const rx = instances[o + 2] * 1.2;
    const ry = instances[o + 3] * 1.2;
    block.minX = Math.min(block.minX, instances[o] - rx);
    block.maxX = Math.max(block.maxX, instances[o] + rx);
    block.minY = Math.min(block.minY, instances[o + 1] - ry);
    block.maxY = Math.max(block.maxY, instances[o + 1] + ry);
    block.maxZ = Math.max(block.maxZ, instances[o + 5]);
  }
  return block;
}

/**
 * Builds every 3D cloud below 4000 m for one forecast hour. The result depends only on the
 * forecast grid and the hour. It takes no camera input on purpose.
 */
export function buildCloudField(grid: WeatherGrid, hourIdx: number): CloudField {
  const originX = mercatorXfromLng(11.0);
  const originY = mercatorYfromLat(46.5);
  const [west, south, east, north] = ALPS_WEATHER_BBOX;
  const cols = Math.round((east - west) / CLOUD_LATTICE_STEP_LNG);
  const rows = Math.ceil((north - south) / CLOUD_LATTICE_STEP_LAT);

  const instances: number[] = [];
  const blocks: CloudBlock[] = [];
  const clusters: CloudCluster[] = [];
  let cell = -1;
  let block = -1;

  const appendCell = (c: number, r: number) => {
    cell += 1;
    const lng = west + (c + 0.5 + (hash2d(c, r, 1) - 0.5) * 0.48) * CLOUD_LATTICE_STEP_LNG;
    const lat = south + (r + 0.5 + (hash2d(c, r, 2) - 0.5) * 0.48) * CLOUD_LATTICE_STEP_LAT;
    if (!bboxContains(grid.bbox, lng, lat)) return;

    const decks = sampleCloudProfileAt(grid, hourIdx, lng, lat).decksBelow4000;
    for (let d = 0; d < decks.length; d++) {
      if (decks[d].coveragePct < CLOUD_MIN_COVERAGE_PCT) continue;
      const start = instances.length / PUFF_INSTANCE_STRIDE_FLOATS;
      appendCloudCluster(instances, originX, originY, lng, lat, decks[d], hash2d(c, r, 10 + d * 3));
      const count = instances.length / PUFF_INSTANCE_STRIDE_FLOATS - start;
      clusters.push({ cell, block, start, count });
    }
  };

  for (let blockRow = 0; blockRow < rows; blockRow += BLOCK_CELLS) {
    for (let blockCol = 0; blockCol < cols; blockCol += BLOCK_CELLS) {
      block += 1;
      const start = instances.length / PUFF_INSTANCE_STRIDE_FLOATS;
      for (let r = blockRow; r < Math.min(rows, blockRow + BLOCK_CELLS); r++) {
        for (let c = blockCol; c < Math.min(cols, blockCol + BLOCK_CELLS); c++) {
          appendCell(c, r);
        }
      }
      const count = instances.length / PUFF_INSTANCE_STRIDE_FLOATS - start;
      if (count > 0) blocks.push(measureBlock(instances, start, count));
    }
  }

  return {
    originX,
    originY,
    instances: new Float32Array(instances),
    puffCount: instances.length / PUFF_INSTANCE_STRIDE_FLOATS,
    cloudCount: clusters.length,
    blocks,
    clusters,
    highCloudPct: Float32Array.from(
      grid.points,
      (pt) => analyzePointCloudProfile(pt, hourIdx).highCloudAbove4000Pct
    ),
    grid,
    hourIdx,
  };
}
