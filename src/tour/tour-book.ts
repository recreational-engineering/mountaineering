import { startsDescending, type TourListState } from './tour-list';
import type { SavedTour, TourWaypoint } from '../types';
import type { CatalogFile, CatalogTour } from './catalog';
import { computeTourStats, isOutAndBack } from './planner';
import { addPending, loadSharedTours, pendingTours, removePending } from './shared-tours';

export interface BookEntry {
  tour: CatalogTour;
  /** With its line, or null where no trail is known. */
  route: SavedTour | null;
  /** Only on this device, not on GitHub yet. */
  isPending: boolean;
}

const routes = new WeakMap<CatalogTour, SavedTour | null>();

/** As the planner and the ranking need it. The same object each time, which their caches rely on. */
export function toRoute(tour: CatalogTour): SavedTour | null {
  const known = routes.get(tour);
  if (known !== undefined) return known;
  const { id, name, attributes, line, goal, startName, way } = tour;
  let route: SavedTour | null = null;
  if (line && line.length > 1) {
    const waypoints: TourWaypoint[] = line.map(([lng, lat, elevation], i) => ({ id: String(i), lng, lat, elevation, slopeDeg: 0 }));
    const [lng, lat, elevationM] = line[0];
    const kind = attributes.includes('hut') ? 'hut' : attributes.includes('bivy') ? 'bivy' : 'peak';
    route = {
      id,
      name,
      attributes,
      waypoints,
      createdAt: 0,
      route: {
        start: { name: startName ?? '', lng, lat, elevationM },
        goal: { name, kind, ...goal },
        isOutAndBack: tour.isOutAndBack ?? false,
        sacGrade: way?.sacGrade ?? 0,
        hasGlacier: way?.hasGlacier ?? false,
        hasFerrata: way?.hasFerrata ?? false,
        offTrailM: 0,
        skiShare: attributes.includes('ski') ? 1 : 0,
      },
    };
  }
  routes.set(tour, route);
  return route;
}

const catalogTours = new WeakMap<SavedTour, CatalogTour>();

/** A tour that was made on this device, as an entry of the list. */
export function toCatalogTour(tour: SavedTour, driveMinutes: number | null = null): CatalogTour {
  const known = catalogTours.get(tour);
  if (known && (driveMinutes === null || !known.hut || known.hut.driveH !== null)) return known;
  const { id, name, attributes, waypoints, route } = tour;
  const hasWayBack = isOutAndBack(waypoints, route);
  const top = waypoints.reduce((a, b) => (b.elevation > a.elevation ? b : a), waypoints[0]);
  const goal = route?.goal ?? (hasWayBack ? waypoints[waypoints.length - 1] : top);
  const elevationM = Math.round('elevationM' in goal && goal.elevationM ? goal.elevationM : top.elevation);
  const stats = computeTourStats(waypoints, [], { route });
  const flags = route ?? tour.way;
  const entry: CatalogTour = {
    id: id.toLowerCase().replace(/[^a-z0-9-]+/g, '-'),
    name,
    attributes,
    goal: { lng: goal.lng, lat: goal.lat, elevationM },
    line: waypoints.map((w) => [w.lng, w.lat, Math.round(w.elevation)]),
    ...(route?.start.name && { startName: route.start.name }),
    isOutAndBack: hasWayBack,
    ...(flags && {
      way: { sacGrade: route?.sacGrade ?? 0, hasGlacier: flags.hasGlacier, hasFerrata: flags.hasFerrata },
    }),
    ...(attributes.includes('hut') && {
      hut: {
        food: null,
        pano: null,
        perks: attributes.includes('lake') ? ['Lake'] : [],
        altitudeM: elevationM,
        climbM: stats.totalAscentM,
        distanceKm: oneWayKm(stats.totalDistanceKm, hasWayBack),
        driveH: driveMinutes === null ? null : Math.round(driveMinutes / 6) / 10,
      },
    }),
  };
  catalogTours.set(tour, entry);
  return entry;
}

export const oneWayKm = (totalKm: number, hasWayBack: boolean) => Math.round((hasWayBack ? totalKm / 2 : totalKm) * 10) / 10;

const pointKey = (lng: number, lat: number) => `${Math.round(lng * 1e5)},${Math.round(lat * 1e5)}`;

/** Whether a tour is the route with less points, and not another version that came with a link. */
function isShortened(tour: CatalogTour, route: SavedTour): boolean {
  if (tour.name !== route.name) return false;
  const points = new Set(route.waypoints.map((w) => pointKey(w.lng, w.lat)));
  return tour.line?.every(([lng, lat]) => points.has(pointKey(lng, lat))) ?? false;
}

/** The bundled huts, what everybody saved, and what is only on this device. */
export class TourBook {
  private bundled: CatalogTour[] = [];
  private shared: CatalogTour[] = [];
  private pending: CatalogTour[] = pendingTours();

  get hasPending(): boolean {
    return this.pending.length > 0;
  }

  async load(onChange: () => void): Promise<void> {
    const bundled = fetch(`${import.meta.env.BASE_URL}huts/catalog.json`)
      .then((r) => (r.ok ? (r.json() as Promise<CatalogFile>) : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(({ tours }) => {
        this.bundled = tours;
        onChange();
      })
      .catch((err: unknown) => console.warn('[tours] huts not loaded:', err));
    await Promise.all([bundled, this.loadShared().then(onChange)]);
  }

  async loadShared(): Promise<void> {
    this.shared = await loadSharedTours();
    this.pending = pendingTours();
  }

  /** Throws a readable reason when the tour cannot be saved. False when the browser has no room for it. */
  keep(tour: CatalogTour): boolean {
    const isKept = addPending(tour);
    this.pending = pendingTours();
    return isKept;
  }

  remove(id: string): void {
    removePending(id);
    this.pending = pendingTours();
  }

  find(id: string): CatalogTour | undefined {
    return [...this.pending, ...this.shared, ...this.bundled].find((t) => t.id === id);
  }

  isPending(id: string): boolean {
    return this.pending.some((t) => t.id === id);
  }

  /** `saved` are the tours that were made on this device. Later sources replace earlier ones. */
  entries(saved: SavedTour[], driveTo: (tour: SavedTour) => number | null): BookEntry[] {
    const entries = new Map<string, BookEntry>();
    for (const tour of this.bundled) entries.set(tour.id, { tour, route: toRoute(tour), isPending: false });
    for (const route of saved) {
      if (route.waypoints.length < 2) continue;
      const tour = toCatalogTour(route, driveTo(route));
      entries.set(tour.id, { tour, route, isPending: !route.isSeed });
    }
    for (const tour of this.shared) entries.set(tour.id, { tour, route: toRoute(tour), isPending: false });
    for (const tour of this.pending) {
      // The line made on this device has more detail than the one that fits into a link
      const known = entries.get(tour.id)?.route;
      entries.set(tour.id, { tour, route: known && isShortened(tour, known) ? known : toRoute(tour), isPending: true });
    }
    return [...entries.values()];
  }
}

const STATE_KEY = 'mt_tour_list_v1';

export function loadListState(fallback: TourListState): TourListState {
  try {
    const raw = JSON.parse(localStorage.getItem(STATE_KEY) ?? 'null') as { withWeather?: unknown; sort?: unknown; isDescending?: unknown } | null;
    const sort = (['weather', 'benefit', 'climb', 'drive'] as const).find((s) => s === raw?.sort);
    return {
      ...fallback,
      ...(typeof raw?.withWeather === 'boolean' && { withWeather: raw.withWeather }),
      ...(sort && {
        sort,
        isDescending: typeof raw?.isDescending === 'boolean' ? raw.isDescending : startsDescending(sort),
      }),
    };
  } catch {
    return fallback;
  }
}

/** Filters start open each time, so that no tour is missing without a visible reason. */
export function saveListState({ withWeather, sort, isDescending }: TourListState): void {
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify({ withWeather, sort, isDescending }));
  } catch {
    // Private windows can refuse to store
  }
}
