import { describe, expect, it } from 'vitest';
import catalog from '../../public/huts/catalog.json';
import { loadSavedTours } from '../data/storage';
import type { CatalogTour } from '../tour/catalog';
import { computeTourStats } from '../tour/planner';
import { checkTour } from '../tour/tour-code';
import { toCatalogTour, toRoute, TourBook } from '../tour/tour-book';

const huts = catalog.tours as unknown as CatalogTour[];

describe('Tours of the list and of this device', () => {
  it('plans a bundled hut with the climb of its line', () => {
    const tour = huts.find((t) => t.id === 'olpererhuette')!;
    const route = toRoute(tour)!;
    expect(toRoute(tour), 'the same object each time').toBe(route);
    const stats = computeTourStats(route.waypoints, [], { route: route.route });
    expect(stats.totalAscentM).toBeGreaterThan(550);
    expect(stats.totalAscentM).toBeLessThan(700);
    expect(toRoute(huts.find((t) => !t.line)!)).toBeNull();
  });

  it('turns every tour of this device into an entry that can be saved', () => {
    for (const saved of loadSavedTours()) {
      const entry = toCatalogTour(saved, 90);
      expect(() => checkTour(entry, 100_000), saved.name).not.toThrow();
      expect(entry.line!.length).toBe(saved.waypoints.length);
    }
  });

  it('marks only own tours as not saved', () => {
    const [seed] = loadSavedTours();
    const own = { ...seed, id: 'tour-1', name: 'Own', isSeed: undefined };
    const entries = new TourBook().entries([seed, own], () => null);
    expect(entries.map((e) => [e.tour.id, e.isPending])).toEqual([[seed.id, false], ['tour-1', true]]);
  });
});
