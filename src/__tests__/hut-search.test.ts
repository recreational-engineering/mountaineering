// @ts-expect-error the app itself has no Node types
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { ALPS_POIS, normalizeText } from '../data/alps-poi';
import { searchUnified } from '../data/geocoder';
import { loadGoals } from '../data/goal-search';
import type { CatalogFile } from '../tour/catalog';

const listed = (JSON.parse(readFileSync('public/huts/catalog.json', 'utf8')) as CatalogFile).tours.map((t) => ({
  name: t.name,
  ...t.goal,
}));

describe('Searching a hut', () => {
  beforeAll(async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const data = readFileSync('public/trails/goals.bin');
    await loadGoals(async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
  });

  it('finds every hut of the list as a hut, once and first', async () => {
    for (const hut of listed) {
      const found = await searchUnified(hut.name, [], listed);
      expect(found[0], hut.name).toMatchObject({ name: hut.name, kind: 'hut', lat: hut.lat, lng: hut.lng });
      expect(found.filter((f) => f.name === hut.name).length, hut.name).toBe(1);
    }
  });

  it('finds huts that are neither in the list nor among the known places', async () => {
    for (const name of ['Roßkogelhütte', 'Zittauer Hütte', 'Nürnberger Hütte']) {
      const [first] = await searchUnified(name, [], []);
      expect(first, name).toMatchObject({ name, kind: 'hut' });
    }
  });

  it('shows a known hut only once', async () => {
    for (const poi of ALPS_POIS.filter((p) => p.kind === 'hut')) {
      const found = await searchUnified(poi.name, [], []);
      // There are two of some names, such as the Hörnlihütte of Zermatt and of Arosa
      const isNear = (f: { lat?: number; lng?: number }) => Math.hypot(f.lat! - poi.lat, f.lng! - poi.lng) < 0.05;
      const near = found.filter((f) => f.kind === 'hut' && isNear(f));
      expect(near.length, poi.name).toBeGreaterThan(0);
      const same = near.filter((f) => normalizeText(f.name) === normalizeText(poi.name));
      expect(same.length, poi.name).toBeLessThanOrEqual(1);
    }
  });
});
