import { bboxContains, CLOUD_3D_MAX_ALT_M, sampleCloudProfileAt, type CloudDeckBand } from '../data/weather-grid';
import type { WeatherGrid } from '../types';

export const CLOUD_VERTEX_STRIDE_FLOATS = 8; // dxMerc, dyMerc, mercZ, nx, ny, nz, height01, density01

export interface CloudMeshChunk {
  vertices: Float32Array;
  indices: Uint16Array;
  indexCount: number;
}

export interface Cloud3DMeshData {
  originX: number;
  originY: number;
  chunks: CloudMeshChunk[];
  cloudCount: number;
  totalTriangles: number;
}

const EARTH_CIRCUMFERENCE_M = 40075016.68557849;
const MAX_VERTS_PER_CHUNK = 60000;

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

class ChunkedMeshAccumulator {
  private readonly chunks: CloudMeshChunk[] = [];
  private verts: number[] = [];
  private indices: number[] = [];
  private vertCount = 0;
  public totalTriangles = 0;

  ensureSpace(neededVerts: number): void {
    if (this.vertCount + neededVerts > MAX_VERTS_PER_CHUNK && this.vertCount > 0) {
      this.flush();
    }
  }

  addPuff(
    cxMerc: number,
    cyMerc: number,
    radiusMercX: number,
    radiusMercY: number,
    puffBaseZ: number,
    puffTopZ: number,
    deckBaseZ: number,
    deckTopZ: number,
    density01: number,
    wobbleSeed: number
  ): void {
    const lonSegs = 8;
    const latRings = 5; // indices 0..5 -> 6 rows including bottom and top poles
    const vertsPerPuff = (latRings + 1) * (lonSegs + 1);
    this.ensureSpace(vertsPerPuff);

    const baseVertexIndex = this.vertCount;
    const puffHeightZ = Math.max(1e-9, puffTopZ - puffBaseZ);
    const deckHeightZ = Math.max(1e-9, deckTopZ - deckBaseZ);

    for (let r = 0; r <= latRings; r++) {
      // phi from -PI/2 (bottom) to +PI/2 (top)
      const v = r / latRings;
      const phi = -Math.PI * 0.5 + v * Math.PI;
      const cosPhi = Math.cos(phi);
      const sinPhi = Math.sin(phi);

      // Flat-bottomed, billowy cauliflower dome profile
      const localH01 =
        sinPhi >= 0
          ? 0.24 + 0.76 * Math.pow(sinPhi, 0.85)
          : 0.24 + 0.24 * sinPhi;
      const mercZ = puffBaseZ + localH01 * puffHeightZ;
      const height01 = Math.max(0, Math.min(1, (mercZ - deckBaseZ) / deckHeightZ));

      // Slightly wider skirt near cloud base for realistic flat-bottomed cumulus silhouette
      const baseSkirt = sinPhi < 0 ? 1.0 + 0.08 * (1 + sinPhi) : 1.0;

      for (let s = 0; s <= lonSegs; s++) {
        const theta = (s / lonSegs) * Math.PI * 2;
        const cosT = Math.cos(theta);
        const sinT = Math.sin(theta);

        const wobble = 1.0 + 0.09 * Math.sin(3 * theta + wobbleSeed) * cosPhi;
        const radial = cosPhi * baseSkirt * wobble;

        const dx = cxMerc + radial * cosT * radiusMercX;
        const dy = cyMerc + radial * sinT * radiusMercY;

        // Analytical outward normal (pointing up on dome top, down on flat underside)
        const nxRaw = cosPhi * cosT;
        const nyRaw = cosPhi * sinT;
        const nzRaw = sinPhi >= 0 ? Math.max(0.12, sinPhi * 1.15) : sinPhi * 1.6;
        const nLen = Math.hypot(nxRaw, nyRaw, nzRaw) || 1;

        this.verts.push(
          dx,
          dy,
          mercZ,
          nxRaw / nLen,
          nyRaw / nLen,
          nzRaw / nLen,
          height01,
          density01
        );
      }
    }

    const rowStride = lonSegs + 1;
    for (let r = 0; r < latRings; r++) {
      for (let s = 0; s < lonSegs; s++) {
        const a = baseVertexIndex + r * rowStride + s;
        const b = a + 1;
        const c = a + rowStride;
        const d = c + 1;
        this.indices.push(a, c, b, b, c, d);
        this.totalTriangles += 2;
      }
    }

    this.vertCount += vertsPerPuff;
  }

  flush(): void {
    if (this.vertCount === 0 || this.indices.length === 0) return;
    this.chunks.push({
      vertices: new Float32Array(this.verts),
      indices: new Uint16Array(this.indices),
      indexCount: this.indices.length,
    });
    this.verts = [];
    this.indices = [];
    this.vertCount = 0;
  }

  finish(): CloudMeshChunk[] {
    this.flush();
    return this.chunks;
  }
}

function appendCloudCluster(
  acc: ChunkedMeshAccumulator,
  originX: number,
  originY: number,
  lng: number,
  lat: number,
  cellLngDeg: number,
  cellLatDeg: number,
  deck: CloudDeckBand,
  seed: number
): void {
  const baseM = Math.max(250, Math.min(deck.baseM, CLOUD_3D_MAX_ALT_M - 250));
  const topM = Math.min(CLOUD_3D_MAX_ALT_M, Math.max(baseM + 250, deck.topM));
  const thicknessM = topM - baseM;
  const density01 = Math.max(0.15, Math.min(1, deck.coveragePct / 100));

  // Scale horizontal cloud footprint with coveragePct so sparse clouds leave open gaps
  const coverScale = 0.42 + 0.56 * Math.sqrt(density01);
  const clusterLngRad = cellLngDeg * 0.52 * coverScale;
  const clusterLatRad = cellLatDeg * 0.52 * coverScale;

  const centerMercX = mercatorXfromLng(lng) - originX;
  const centerMercY = mercatorYfromLat(lat) - originY;
  const radiusMercX = Math.abs(mercatorXfromLng(lng + clusterLngRad) - mercatorXfromLng(lng));
  const radiusMercY = Math.abs(mercatorYfromLat(lat + clusterLatRad) - mercatorYfromLat(lat));

  const deckBaseZ = mercatorZfromAltitude(baseM, lat);
  const deckTopZ = mercatorZfromAltitude(topM, lat);

  const archetype = getClusterArchetype(thicknessM, seed);
  for (const puff of archetype) {
    const puffBaseM = baseM + puff.baseFrac * thicknessM;
    const puffTopM = Math.min(CLOUD_3D_MAX_ALT_M, baseM + puff.topFrac * thicknessM);
    const puffBaseZ = mercatorZfromAltitude(puffBaseM, lat);
    const puffTopZ = mercatorZfromAltitude(puffTopM, lat);

    acc.addPuff(
      centerMercX + puff.offsetX * radiusMercX,
      centerMercY + puff.offsetY * radiusMercY,
      radiusMercX * puff.radiusFrac,
      radiusMercY * puff.radiusFrac,
      puffBaseZ,
      puffTopZ,
      deckBaseZ,
      deckTopZ,
      density01,
      puff.wobbleSeed
    );
  }
}

/**
 * Generates sculpted, chunked 3D cloud mesh geometry for all clouds between ground
 * and 4000 m ASL from the active weather grids. Uses Mercator coordinates relative
 * to an Alps center origin (RTC) for jitter-free high-zoom WebGL rendering.
 */
export function buildCloud3DMesh(
  baseGrid: WeatherGrid | null,
  refinedGrid: WeatherGrid | null,
  hourIdx: number
): Cloud3DMeshData {
  const originX = mercatorXfromLng(11.0);
  const originY = mercatorYfromLat(46.5);

  if (!baseGrid && !refinedGrid) {
    return { originX, originY, chunks: [], cloudCount: 0, totalTriangles: 0 };
  }

  const acc = new ChunkedMeshAccumulator();
  let cloudCount = 0;

  const sampleGridClouds = (
    grid: WeatherGrid,
    subCols: number,
    subRows: number,
    excludeBbox: [number, number, number, number] | null,
    salt: number
  ) => {
    const [west, south, east, north] = grid.bbox;
    const cellLng = (east - west) / subCols;
    const cellLat = (north - south) / subRows;

    for (let r = 0; r < subRows; r++) {
      for (let c = 0; c < subCols; c++) {
        const jx = (hash2d(c, r, salt + 1) - 0.5) * 0.48;
        const jy = (hash2d(c, r, salt + 2) - 0.5) * 0.48;
        const lng = west + (c + 0.5 + jx) * cellLng;
        const lat = south + (r + 0.5 + jy) * cellLat;

        if (excludeBbox && bboxContains(excludeBbox, lng, lat)) {
          continue;
        }

        const profile = sampleCloudProfileAt(grid, hourIdx, lng, lat);
        if (profile.decksBelow4000.length === 0) continue;

        for (let dIdx = 0; dIdx < profile.decksBelow4000.length; dIdx++) {
          const deck = profile.decksBelow4000[dIdx];
          if (deck.coveragePct < 12) continue;
          const seed = hash2d(c, r, salt + 10 + dIdx * 3);
          appendCloudCluster(
            acc,
            originX,
            originY,
            lng,
            lat,
            cellLng,
            cellLat,
            deck,
            seed
          );
          cloudCount += 1;
        }
      }
    }
  };

  // High-resolution local valley clouds inside refinedGrid
  if (refinedGrid) {
    sampleGridClouds(refinedGrid, 14, 10, null, 100);
  }

  // Regional Alps-wide clouds outside refinedGrid (zero double-stacking)
  if (baseGrid) {
    sampleGridClouds(baseGrid, 24, 14, refinedGrid ? refinedGrid.bbox : null, 0);
  }

  const chunks = acc.finish();
  return {
    originX,
    originY,
    chunks,
    cloudCount,
    totalTriangles: acc.totalTriangles,
  };
}
