// @ts-expect-error the app itself has no Node types
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { costBenefit, type CatalogFile } from '../tour/catalog';
import { climbOf } from '../tour/trail-network';

const PATH = 'public/huts/catalog.json';
const { version, tours } = JSON.parse(readFileSync(PATH, 'utf8')) as CatalogFile;
const byId = (id: string) => tours.find((t) => t.id === id)!;

const metres = (a: { lng: number; lat: number }, b: { lng: number; lat: number }) =>
  Math.hypot((a.lng - b.lng) * Math.cos((a.lat * Math.PI) / 180), a.lat - b.lat) * 111_320;

describe('Bundled huts (scripts/build-hut-catalog)', () => {
  it('has all huts in the format of the catalog', () => {
    expect(version).toBe(1);
    expect(tours).toHaveLength(37);
    expect(new Set(tours.map((t) => t.id)).size).toBe(37);
    const numberOrNull = (v: unknown) => v === null || (typeof v === 'number' && v > 0);
    for (const t of tours) {
      expect(t.id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(t.name).not.toBe('');
      expect(t.goal.lng, t.id).toSatisfy((v: number) => v > 5 && v < 17);
      expect(t.goal.lat, t.id).toSatisfy((v: number) => v > 43 && v < 49);
      const hut = t.hut!;
      expect(Math.abs(t.goal.elevationM - hut.altitudeM), t.id).toBeLessThanOrEqual(60);
      for (const v of [hut.climbM, hut.distanceKm, hut.driveH]) expect(v, t.id).toSatisfy(numberOrNull);
      for (const v of [hut.food, hut.pano]) expect([null, 0, 1, 2, 3], t.id).toContain(v);
      expect(t.attributes).toEqual(['hike', 'hut', ...(hut.perks.includes('Lake') ? ['lake'] : [])]);
    }
  });

  it('has every photo, and none that no hut shows', () => {
    const files = (readdirSync('public/huts') as string[]).filter((f) => f !== 'catalog.json').sort();
    expect(tours.flatMap((t) => t.hut!.photo ?? []).sort()).toEqual(files);
  });

  it('leads to the huts with a plausible climb', () => {
    const lines = tours.filter((t) => t.line);
    expect(lines).toHaveLength(32);
    for (const { id, line, goal, isOutAndBack } of lines) {
      const [lng, lat, end] = line!.at(-1)!;
      expect(metres({ lng, lat }, goal), id).toBeLessThan(100);
      // The trail network has the cliff of the Tegernseer Hütte 110 m too low
      expect(Math.abs(end - goal.elevationM), id).toBeLessThan(id === 'tegernseer-huette' ? 115 : 40);
      const { ascentM } = climbOf(line!);
      const rise = end - line![0][2];
      expect(ascentM, id).toBeGreaterThan(rise - 10);
      expect(ascentM, id).toBeLessThan(rise + 350);
      expect(isOutAndBack, id).toBe(true);
    }
  });

  it('gives the cost benefit of the hut database', () => {
    const olperer = costBenefit(byId('olpererhuette').hut!)!;
    const benefit = 1 / 4 + 2 * 3 + 0.25 + 0.25 + 2389 / 2500;
    const effort = (0.605 * 4 * 0.3 * 2.5) / 4;
    expect(olperer.benefit).toBeCloseTo(benefit, 6);
    expect(olperer.effort).toBeCloseTo(effort, 6);
    expect(olperer.score).toBeCloseTo(benefit / effort, 6);
    // Berliner Hütte: (0.5 + 3 + 0.25 + 0.8168) / (0.813 * 4 * 9 * 2.5 / 40)
    expect(costBenefit(byId('berliner-huette').hut!)!.score).toBeCloseTo(4.5668 / 1.82925, 6);
    expect(costBenefit(byId('karlsbader-huette').hut!)).toBeNull();
  });

  it('stays small', () => {
    expect(statSync(PATH).size).toBeLessThan(600_000);
  });
});
