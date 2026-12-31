import { describe, expect, it, vi } from 'vitest';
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

  it('shows the line of a changed tour, and the full line of a shortened one', () => {
    const items = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) });
    const [seed] = loadSavedTours();
    const own = { ...seed, id: 'tour-1', isSeed: undefined };
    const tour = toCatalogTour(own);
    const book = new TourBook();
    const routeOf = () => book.entries([own], () => null)[0].route;
    book.keep({ ...tour, line: [tour.line![0], tour.line!.at(-1)!] });
    expect(routeOf()).toBe(own);
    book.keep({ ...tour, line: [[11, 47, 1000], [11.01, 47.01, 1500]] });
    expect(routeOf()!.waypoints.length).toBe(2);
    vi.unstubAllGlobals();
  });

  it('marks only own tours as not saved', () => {
    const [seed] = loadSavedTours();
    const own = { ...seed, id: 'tour-1', name: 'Own', isSeed: undefined };
    const entries = new TourBook().entries([seed, own], () => null);
    expect(entries.map((e) => [e.tour.id, e.isPending])).toEqual([[seed.id, false], ['tour-1', true]]);
  });
});
