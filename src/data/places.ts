/**
 * Closed areas, nature reserves and huts of the Alps from OpenStreetMap, bundled with the app
 * (`scripts/build-places.mjs`), so both also work without internet.
 */
export interface Zone {
  name?: string;
  website?: string;
  /** What the map says about the area, in its own language. */
  note?: string;
  /**
   * Closed, or a request to keep out, or a duty to stay on the paths. "reserve" has no such rule on
   * the map. The app shows all but "closed" as restricted, see `categoryOf`.
   */
  rule: 'closed' | 'avoid' | 'paths' | 'reserve';
  /** Yearly periods from and to, both month × 100 + day. */
  periods?: Array<[from: number, to: number]>;
  /** Valid in winter without exact days on the map. */
  season?: 'winter';
  /** Lies within another restricted area, so drawing it too would only darken the map. */
  inside?: true;
  polygons: number[][][][];
}

export interface Hut {
  lng: number;
  lat: number;
  name: string;
  kind: 'hut' | 'shelter';
  ele?: number;
  beds?: number;
  winterRoom?: 'yes' | 'no';
  winterBeds?: number;
  hours?: string;
  phone?: string;
  website?: string;
}

/** For winter zones without exact days, from the usual signs of the protection areas in the Alps. */
const WINTER: [number, number] = [1101, 531];

const periodsOf = (zone: Zone) => zone.periods ?? (zone.season === 'winter' ? [WINTER] : null);

/** Whether the zone's rule holds on a day such as "2026-12-31". */
export function isZoneActive(zone: Zone, date: string): boolean {
  const periods = periodsOf(zone);
  if (!periods) return true;
  const day = Number(date.slice(5, 7)) * 100 + Number(date.slice(8, 10));
  return periods.some(([from, to]) => (from <= to ? day >= from && day <= to : day >= from || day <= to));
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayText = (day: number) => `${day % 100} ${MONTHS[Math.floor(day / 100) - 1]}`;

/** For example "1 Dec to 30 Apr". */
export function zonePeriodText(zone: Zone): string {
  if (zone.periods) return zone.periods.map(([from, to]) => `${dayText(from)} to ${dayText(to)}`).join(', ');
  return zone.season === 'winter' ? 'Winter' : 'All year';
}

export type ZoneCategory = 'closed' | 'restricted';
export const categoryOf = (zone: Zone): ZoneCategory => (zone.rule === 'closed' ? 'closed' : 'restricted');
export const ZONE_CATEGORY_TEXT: Record<ZoneCategory, string> = { closed: 'No access', restricted: 'Restricted' };

/** What a restriction asks for, in the details of a place. */
export const ZONE_RULE_TEXT: Record<Zone['rule'], string> = {
  closed: '',
  avoid: 'Please keep out',
  paths: 'Stay on paths',
  reserve: 'Nature reserve',
};

function isInRing(ring: number[][], lng: number, lat: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** West, south, east and north end of a zone, because most of the thousands are far away. */
const boxes = new WeakMap<Zone, number[]>();
function boxOf(zone: Zone): number[] {
  let box = boxes.get(zone);
  if (!box) {
    box = [180, 90, -180, -90];
    for (const [outer] of zone.polygons) {
      for (const [lng, lat] of outer) {
        box = [Math.min(box[0], lng), Math.min(box[1], lat), Math.max(box[2], lng), Math.max(box[3], lat)];
      }
    }
    boxes.set(zone, box);
  }
  return box;
}

const isInBox = ([w, s, e, n]: number[], lng: number, lat: number) => lng >= w && lng <= e && lat >= s && lat <= n;

const isInZone = (zone: Zone, lng: number, lat: number) =>
  isInBox(boxOf(zone), lng, lat) &&
  zone.polygons.some(([outer, ...holes]) => isInRing(outer, lng, lat) && !holes.some((h) => isInRing(h, lng, lat)));

const STRICTEST: Zone['rule'][] = ['closed', 'avoid', 'paths', 'reserve'];

export class PlaceStore {
  zones: Zone[] = [];
  huts: Hut[] = [];
  /** Winter routes on which the Swiss wildlife areas may be crossed. */
  routes: number[][][] = [];
  /** Null until the zones are there, so that an area without zones is not confused with missing data. */
  status: 'loading' | 'ready' | 'failed' = 'loading';
  private loading: Promise<void> | null = null;
  hasReserves = false;
  private loadingReserves: Promise<void> | null = null;

  constructor(private readonly base: string = import.meta.env.BASE_URL) {}

  /** Asks again after a failure. */
  load(): Promise<void> {
    this.loading ??= Promise.all([this.read<Zone>('zones'), this.read<Hut>('huts'), this.read<number[][]>('zone-routes')])
      .then(([zones, huts, routes]) => {
        this.zones = zones;
        this.routes = routes;
        this.huts = huts;
        this.status = 'ready';
      })
      .catch((err: unknown) => {
        this.loading = null;
        this.status = 'failed';
        throw err;
      });
    return this.loading;
  }

  /** Nature reserves are many, so they come only when their layer is switched on. */
  loadReserves(): Promise<void> {
    this.loadingReserves ??= Promise.all([this.load(), this.read<Zone>('reserves')])
      .then(([, reserves]) => {
        this.zones = [...this.zones, ...reserves];
        this.hasReserves = true;
      })
      .catch((err: unknown) => {
        this.loadingReserves = null;
        throw err;
      });
    return this.loadingReserves;
  }

  private async read<T>(name: string): Promise<T[]> {
    const res = await fetch(`${this.base}places/${name}.json`);
    if (!res.ok) throw new Error(`${name}.json: HTTP ${res.status}`);
    return (await res.json()) as T[];
  }

  /** All zones at a place, the strictest first. */
  zonesAt(lng: number, lat: number): Zone[] {
    return this.zones
      .filter((zone) => isInZone(zone, lng, lat))
      .sort((a, b) => STRICTEST.indexOf(a.rule) - STRICTEST.indexOf(b.rule));
  }

  hutNear(lng: number, lat: number, withinM: number): Hut | null {
    const mLng = 111_320 * Math.cos((lat * Math.PI) / 180);
    let best: Hut | null = null;
    let bestM = withinM;
    for (const hut of this.huts) {
      const m = Math.hypot((hut.lng - lng) * mLng, (hut.lat - lat) * 111_320);
      if (m <= bestM) [best, bestM] = [hut, m];
    }
    return best;
  }

  /** The zones that hold on a day, for the map. The strictest are drawn last, on top. */
  zoneFeatures(date: string) {
    return {
      type: 'FeatureCollection' as const,
      features: this.zones
        .filter((zone) => !zone.inside && isZoneActive(zone, date))
        .sort((a, b) => STRICTEST.indexOf(b.rule) - STRICTEST.indexOf(a.rule))
        .map((zone) => ({
          type: 'Feature' as const,
          properties: { category: categoryOf(zone) },
          geometry: { type: 'MultiPolygon' as const, coordinates: zone.polygons },
        })),
    };
  }

  routeFeatures() {
    return {
      type: 'FeatureCollection' as const,
      features: [
        { type: 'Feature' as const, properties: {}, geometry: { type: 'MultiLineString' as const, coordinates: this.routes } },
      ],
    };
  }

  hutFeatures() {
    return {
      type: 'FeatureCollection' as const,
      features: this.huts.map(({ lng, lat, name, ele, kind }) => ({
        type: 'Feature' as const,
        properties: { name, ele, kind },
        geometry: { type: 'Point' as const, coordinates: [lng, lat] },
      })),
    };
  }
}
