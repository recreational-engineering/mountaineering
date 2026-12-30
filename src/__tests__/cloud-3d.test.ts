import { describe, expect, it } from 'vitest';
import { ALPS_WEATHER_BBOX } from '../config/alps';
import { analyzePointCloudProfile, CLOUD_3D_MAX_ALT_M } from '../data/weather-grid';
import {
  altitudeFromMercatorZ,
  buildCloudField,
  mercatorXfromLng,
  PUFF_INSTANCE_STRIDE_FLOATS,
  PUFF_TEMPLATE,
  PUFF_VERTEX_STRIDE_FLOATS,
} from '../map/cloud-3d-geometry';
import { isBlockInView } from '../map/cloud-3d-layer';
import { makeGrid, makePoint } from './cloud-fixtures';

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

describe('buildCloudField (3D cloud geometry)', () => {
  const valley: [number, number, number, number] = [10.8, 47.0, 11.6, 47.5];
  const stratus = { elevation: 900, cloudTotal: 75, cloud850: 75, gh850: 1500 };

  it('generates zero clouds when sky is clear or only high clouds (> 4000 m) exist', () => {
    const clear = buildCloudField(makeGrid('clear', ALPS_WEATHER_BBOX, { cloudTotal: 0 }), 0);
    expect(clear.cloudCount).toBe(0);
    expect(clear.puffCount).toBe(0);
    expect(clear.blocks).toHaveLength(0);

    const highOnly = buildCloudField(
      makeGrid('high', ALPS_WEATHER_BBOX, {
        cloudTotal: 90,
        cloudHigh: 90,
        cloud600: 85,
        gh600: 4300,
      }),
      0
    );
    expect(highOnly.cloudCount).toBe(0);
  });

  it('caps clouds at 4000 m and makes deep decks taller than stratus', () => {
    const tower = {
      elevation: 900,
      cloudTotal: 95,
      cloud850: 85,
      gh850: 1460,
      cloud750: 90,
      gh750: 2470,
      cloud700: 85,
      gh700: 3010,
    };
    const measure = (opts: Parameters<typeof makePoint>[2]) => {
      const field = buildCloudField(makeGrid('g', valley, opts), 0);
      expect(field.cloudCount).toBeGreaterThan(30);
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (let i = 0; i < field.puffCount; i++) {
        minZ = Math.min(minZ, field.instances[i * PUFF_INSTANCE_STRIDE_FLOATS + 4]);
        maxZ = Math.max(maxZ, field.instances[i * PUFF_INSTANCE_STRIDE_FLOATS + 5]);
      }
      return {
        topM: altitudeFromMercatorZ(maxZ, 47.25),
        spanM: altitudeFromMercatorZ(maxZ - minZ, 47.25),
      };
    };
    const s = measure(stratus);
    const t = measure(tower);
    expect(s.topM).toBeLessThanOrEqual(CLOUD_3D_MAX_ALT_M + 30);
    expect(t.topM).toBeLessThanOrEqual(CLOUD_3D_MAX_ALT_M + 30);
    expect(t.spanM).toBeGreaterThan(s.spanM * 1.5);
  });

  it('has a valid puff shape whose far version keeps the outline and the summit', () => {
    const { vertices, indicesNear, indicesFar } = PUFF_TEMPLATE;
    const count = vertices.length / PUFF_VERTEX_STRIDE_FLOATS;
    for (let v = 0; v < count; v++) {
      const [, , h, nx, ny, nz] = vertices.slice(v * PUFF_VERTEX_STRIDE_FLOATS);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThanOrEqual(1);
      expect(Math.hypot(nx, ny, nz)).toBeCloseTo(1, 5);
    }
    const extent = (indices: Uint16Array) => {
      const used = [...new Set(indices)];
      expect(Math.max(...used)).toBeLessThan(count);
      const at = (v: number, k: number) => vertices[v * PUFF_VERTEX_STRIDE_FLOATS + k];
      return {
        radius: Math.max(...used.map((v) => Math.hypot(at(v, 0), at(v, 1)))),
        bottom: Math.min(...used.map((v) => at(v, 2))),
        top: Math.max(...used.map((v) => at(v, 2))),
      };
    };
    expect(extent(indicesFar)).toEqual(extent(indicesNear));
    expect(indicesFar.length).toBeLessThan(indicesNear.length);
  });

  it('keeps every cloud in place when the forecast grid covers another area', () => {
    const wide = buildCloudField(makeGrid('wide', ALPS_WEATHER_BBOX, stratus), 0);
    const narrow = buildCloudField(makeGrid('narrow', valley, stratus), 0);
    const centres = (f: typeof wide) => {
      const set = new Set<string>();
      for (let i = 0; i < f.puffCount; i++) {
        const o = i * PUFF_INSTANCE_STRIDE_FLOATS;
        set.add(`${f.instances[o].toFixed(8)},${f.instances[o + 1].toFixed(8)}`);
      }
      return set;
    };
    const all = centres(wide);
    expect(narrow.puffCount).toBeGreaterThan(100);
    for (const c of centres(narrow)) expect(all.has(c)).toBe(true);
  });

  it('skips drawing only the blocks that are out of view', () => {
    const field = buildCloudField(makeGrid('wide', ALPS_WEATHER_BBOX, stratus), 0);
    // Orthographic look straight down on 1 degree around 11 E
    const k = 2 / (mercatorXfromLng(12) - mercatorXfromLng(11));
    const matrix = [k, 0, 0, 0, 0, k, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1];
    const half = 1 / k;
    const seen = field.blocks.filter((b) => isBlockInView(b, matrix, 1));
    const overlapping = field.blocks.filter(
      (b) => b.maxX >= -half && b.minX <= half && b.maxY >= -half && b.minY <= half
    );
    expect(seen).toEqual(overlapping);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.length).toBeLessThan(field.blocks.length);
  });
});
