import { describe, expect, it } from 'vitest';
import { ALPS_WEATHER_BBOX } from '../config/alps';
import { analyzePointCloudProfile, CLOUD_3D_MAX_ALT_M } from '../data/weather-grid';
import {
  altitudeFromMercatorZ,
  buildCloud3DMesh,
  CLOUD_VERTEX_STRIDE_FLOATS,
} from '../map/cloud-3d-geometry';
import type { WeatherGrid, WeatherGridPoint } from '../types';

function makePoint(
  lng: number,
  lat: number,
  opts: {
    elevation?: number;
    cloudTotal?: number;
    cloudLow?: number;
    cloudMid?: number;
    cloudHigh?: number;
    cloud925?: number;
    cloud850?: number;
    cloud750?: number;
    cloud700?: number;
    cloud600?: number;
    cloud500?: number;
    gh925?: number;
    gh850?: number;
    gh750?: number;
    gh700?: number;
    gh600?: number;
    gh500?: number;
  } = {}
): WeatherGridPoint {
  const f = (v: number) => new Float32Array([v]);
  return {
    lng,
    lat,
    elevation: opts.elevation ?? 1200,
    times: ['2026-12-30T12:00'],
    snowDepthCm: f(80),
    snowfallCm: f(0),
    cloudTotal: f(opts.cloudTotal ?? 0),
    cloudLow: f(opts.cloudLow ?? 0),
    cloudMid: f(opts.cloudMid ?? 0),
    cloudHigh: f(opts.cloudHigh ?? 0),
    cloud925: f(opts.cloud925 ?? 0),
    cloud850: f(opts.cloud850 ?? 0),
    cloud750: f(opts.cloud750 ?? 0),
    cloud700: f(opts.cloud700 ?? 0),
    cloud600: f(opts.cloud600 ?? 0),
    cloud500: f(opts.cloud500 ?? 0),
    gh925: f(opts.gh925 ?? 760),
    gh850: f(opts.gh850 ?? 1460),
    gh750: f(opts.gh750 ?? 2470),
    gh700: f(opts.gh700 ?? 3010),
    gh600: f(opts.gh600 ?? 4200),
    gh500: f(opts.gh500 ?? 5570),
    windSpeedKmh: f(20),
    windGustsKmh: f(30),
    windDirectionDeg: f(270),
    temperatureC: f(-2),
    groundTempC: f(-2),
    precipMm: f(0),
    rainMm: f(0),
    freezingLevelM: f(1600),
    snowQuality: f(75),
    snowAgeHours: f(12),
    freshSnow24hCm: f(10),
    freshSnow72hCm: f(15),
  };
}

function makeGrid(
  id: string,
  bbox: [number, number, number, number],
  opts: Parameters<typeof makePoint>[2] = {}
): WeatherGrid {
  const [w, s, e, n] = bbox;
  const cols = 3;
  const rows = 3;
  const points: WeatherGridPoint[] = [];
  for (let r = 0; r < rows; r++) {
    const lat = s + ((n - s) * r) / (rows - 1);
    for (let c = 0; c < cols; c++) {
      const lng = w + ((e - w) * c) / (cols - 1);
      points.push(makePoint(lng, lat, opts));
    }
  }
  return {
    id,
    bbox,
    cols,
    rows,
    times: ['2026-12-30T12:00'],
    points,
    fetchedAt: Date.now(),
    isCached: false,
  };
}

describe('analyzePointCloudProfile (vertical cloud classification)', () => {
  it('returns empty decks and 0% high cloud when sky is clear', () => {
    const pt = makePoint(11.4, 47.2, { cloudTotal: 0 });
    const profile = analyzePointCloudProfile(pt, 0);
    expect(profile.totalPct).toBe(0);
    expect(profile.highCloudAbove4000Pct).toBe(0);
    expect(profile.lowMidCloudBelow4000Pct).toBe(0);
    expect(profile.decksBelow4000).toEqual([]);
  });

  it('classifies clouds strictly above 4000 m as highCloudAbove4000Pct with no 3D decks below 4000 m', () => {
    const pt = makePoint(11.4, 47.2, {
      cloudTotal: 85,
      cloudHigh: 85,
      cloud600: 80,
      gh600: 4250,
      cloud500: 70,
      gh500: 5600,
    });
    const profile = analyzePointCloudProfile(pt, 0);
    expect(profile.highCloudAbove4000Pct).toBeGreaterThanOrEqual(80);
    expect(profile.decksBelow4000).toEqual([]);
    expect(profile.lowMidCloudBelow4000Pct).toBe(0);
  });

  it('extracts a single stratus deck for 850 hPa clouds below 4000 m', () => {
    const pt = makePoint(11.4, 47.2, {
      elevation: 900,
      cloudTotal: 75,
      cloud850: 75,
      gh850: 1500,
    });
    const profile = analyzePointCloudProfile(pt, 0);
    expect(profile.highCloudAbove4000Pct).toBe(0);
    expect(profile.decksBelow4000).toHaveLength(1);
    const deck = profile.decksBelow4000[0];
    expect(deck.baseM).toBeGreaterThanOrEqual(250);
    expect(deck.baseM).toBeLessThan(1500);
    expect(deck.topM).toBeGreaterThan(1500);
    expect(deck.topM).toBeLessThanOrEqual(CLOUD_3D_MAX_ALT_M);
    expect(deck.coveragePct).toBe(75);
  });

  it('merges multi-level clouds (850 + 750 + 700 hPa) into a deeper vertical deck capped at 4000 m', () => {
    const pt = makePoint(11.4, 47.2, {
      elevation: 900,
      cloudTotal: 95,
      cloud850: 80,
      gh850: 1460,
      cloud750: 90,
      gh750: 2470,
      cloud700: 85,
      gh700: 3010,
    });
    const profile = analyzePointCloudProfile(pt, 0);
    expect(profile.decksBelow4000).toHaveLength(1);
    const deck = profile.decksBelow4000[0];
    expect(deck.topM - deck.baseM).toBeGreaterThan(1600);
    expect(deck.topM).toBeLessThanOrEqual(CLOUD_3D_MAX_ALT_M);
    expect(deck.convectiveRatio).toBeGreaterThan(0.7);
  });

  it('falls back to cloudLow/cloudMid when pressure-level clouds are zero', () => {
    const pt = makePoint(11.4, 47.2, {
      elevation: 800,
      cloudTotal: 65,
      cloudLow: 60,
      cloudMid: 0,
    });
    const profile = analyzePointCloudProfile(pt, 0);
    expect(profile.decksBelow4000).toHaveLength(1);
    expect(profile.decksBelow4000[0].topM).toBeLessThanOrEqual(CLOUD_3D_MAX_ALT_M);
  });
});

describe('buildCloud3DMesh (3D cloud geometry generator)', () => {
  it('generates zero clouds when sky is clear or only high clouds (> 4000 m) exist', () => {
    const clearGrid = makeGrid('clear', ALPS_WEATHER_BBOX, { cloudTotal: 0 });
    const clearMesh = buildCloud3DMesh(clearGrid, null, 0);
    expect(clearMesh.cloudCount).toBe(0);
    expect(clearMesh.chunks).toHaveLength(0);

    const highOnlyGrid = makeGrid('high', ALPS_WEATHER_BBOX, {
      cloudTotal: 90,
      cloudHigh: 90,
      cloud600: 85,
      gh600: 4300,
    });
    const highMesh = buildCloud3DMesh(highOnlyGrid, null, 0);
    expect(highMesh.cloudCount).toBe(0);
    expect(highMesh.chunks).toHaveLength(0);
  });

  it('builds valid chunked 3D cloud geometry capped at 4000 m with unit normals and realistic vertical thickness', () => {
    const stratusGrid = makeGrid('stratus', [10.8, 47.0, 11.6, 47.5], {
      elevation: 900,
      cloudTotal: 75,
      cloud850: 75,
      gh850: 1500,
    });
    const toweringGrid = makeGrid('tower', [10.8, 47.0, 11.6, 47.5], {
      elevation: 900,
      cloudTotal: 95,
      cloud850: 85,
      gh850: 1460,
      cloud750: 90,
      gh750: 2470,
      cloud700: 85,
      gh700: 3010,
    });

    const stratusMesh = buildCloud3DMesh(null, stratusGrid, 0);
    const toweringMesh = buildCloud3DMesh(null, toweringGrid, 0);

    expect(stratusMesh.cloudCount).toBeGreaterThan(50);
    expect(stratusMesh.chunks.length).toBeGreaterThan(0);
    expect(stratusMesh.totalTriangles).toBeGreaterThan(1000);

    const measureZBounds = (mesh: ReturnType<typeof buildCloud3DMesh>) => {
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const chunk of mesh.chunks) {
        const vertCount = chunk.vertices.length / CLOUD_VERTEX_STRIDE_FLOATS;
        expect(Number.isInteger(vertCount)).toBe(true);
        for (let i = 0; i < chunk.indices.length; i++) {
          expect(chunk.indices[i]).toBeLessThan(vertCount);
        }
        for (let v = 0; v < vertCount; v++) {
          const base = v * CLOUD_VERTEX_STRIDE_FLOATS;
          const z = chunk.vertices[base + 2];
          if (z < minZ) minZ = z;
          if (z > maxZ) maxZ = z;
          const nx = chunk.vertices[base + 3];
          const ny = chunk.vertices[base + 4];
          const nz = chunk.vertices[base + 5];
          const len = Math.hypot(nx, ny, nz);
          expect(len).toBeCloseTo(1, 3);
        }
      }
      return { minZ, maxZ };
    };

    const sBounds = measureZBounds(stratusMesh);
    const tBounds = measureZBounds(toweringMesh);

    const sMaxAltM = altitudeFromMercatorZ(sBounds.maxZ, 47.25);
    const tMaxAltM = altitudeFromMercatorZ(tBounds.maxZ, 47.25);
    const sSpanM = altitudeFromMercatorZ(sBounds.maxZ - sBounds.minZ, 47.25);
    const tSpanM = altitudeFromMercatorZ(tBounds.maxZ - tBounds.minZ, 47.25);

    expect(sMaxAltM).toBeLessThanOrEqual(CLOUD_3D_MAX_ALT_M + 30);
    expect(tMaxAltM).toBeLessThanOrEqual(CLOUD_3D_MAX_ALT_M + 30);
    expect(tSpanM).toBeGreaterThan(sSpanM * 1.5);
  });

  it('replaces baseGrid clouds inside refinedGrid.bbox without double-stacking', () => {
    const baseGrid = makeGrid('base', ALPS_WEATHER_BBOX, {
      elevation: 900,
      cloudTotal: 80,
      cloud850: 80,
      gh850: 1500,
    });
    // Refined grid covering the entire Alps bbox with clear skies should suppress all baseGrid clouds
    const clearRefined = makeGrid('clear-refined', ALPS_WEATHER_BBOX, {
      cloudTotal: 0,
    });

    const mesh = buildCloud3DMesh(baseGrid, clearRefined, 0);
    expect(mesh.cloudCount).toBe(0);
    expect(mesh.chunks).toHaveLength(0);
  });
});
