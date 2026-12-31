import { haversineMeters } from '../data/dem';

/** A serviced hut of the Alps as rated from the terrain by `scripts/build-hut-views.mjs`. */
export interface HutView {
  name: string;
  lng: number;
  lat: number;
  ele: number;
  region?: string;
  /** How far and wide the view is, as a rank among all huts from 0 to 100. */
  view: number;
  /** How freely the hut stands above the ground around it, as a rank from 0 to 100. */
  free: number;
  lake?: string;
  lakeM?: number;
  /** A lift ends next to the hut. */
  atLift?: true;
  /** Easiest way up in summer, one way. Missing where no trail from a road is known. */
  climbM?: number;
  distanceKm?: number;
  start?: [lng: number, lat: number];
  startName?: string;
  ferrata?: true;
  glacier?: true;
  beds?: number;
  website?: string;
}

export interface HutSuggestion {
  hut: HutView;
  /** 0 to 100 */
  match: number;
}

type Place = { lng: number; lat: number };

/** Positions of the same hut from two sources differ by less. */
const SAME_HUT_M = 300;
const MIN_CLIMB_M = 300;
const MAX_CLIMB_M = 2000;
const MIN_DISTANCE_KM = 2;
/** Share of the hut's own quality, so that of two equally similar huts the finer one comes first. */
const QUALITY_SHARE = 0.35;
/** Long drives are welcome, so an hour more only decides between huts that are nearly as similar. */
const COST_PER_DRIVE_HOUR = 0.02;

const clamp = (n: number) => Math.min(1, Math.max(0, n));

/** What Max looks for in a hut, each from 0 to 1, with its weight. */
const WEIGHTS = { view: 0.3, free: 0.2, height: 0.18, lake: 0.17, ease: 0.15 };
type Traits = Record<keyof typeof WEIGHTS, number>;
const KEYS = Object.keys(WEIGHTS) as Array<keyof Traits>;

function traitsOf(hut: HutView): Traits {
  // As in the effort of the Cost Benefit score, without the drive, which may be long
  const effort = hut.climbM && hut.distanceKm ? (hut.climbM / 1000) * 0.4 * hut.distanceKm : 3;
  return {
    view: hut.view / 100,
    free: hut.free / 100,
    height: clamp((hut.ele - 1500) / 1300),
    lake: hut.lakeM === undefined ? 0 : Math.exp(-Math.max(0, hut.lakeM - 200) / 500),
    ease: 1 / (1 + effort / 2.5),
  };
}

const sumOf = (value: (key: keyof Traits) => number) => KEYS.reduce((sum, key) => sum + WEIGHTS[key] * value(key), 0);

const isSamePlace = (a: Place, b: Place) =>
  Math.abs(a.lat - b.lat) < 0.01 && haversineMeters(a.lat, a.lng, b.lat, b.lng) < SAME_HUT_M;

/** The rated hut at a place, if there is one. */
export function hutViewAt(huts: HutView[], place: Place): HutView | null {
  const near = huts.filter((h) => isSamePlace(h, place));
  const distance = (h: HutView) => haversineMeters(h.lat, h.lng, place.lat, place.lng);
  return near.sort((a, b) => distance(a) - distance(b))[0] ?? null;
}

/** A real hut tour: not next to a lift or a road, and no more climb than a day allows. */
function isTour({ climbM, distanceKm, atLift }: HutView): boolean {
  if (climbM === undefined || distanceKm === undefined || atLift) return false;
  return climbM >= MIN_CLIMB_M && climbM <= MAX_CLIMB_M && distanceKm >= MIN_DISTANCE_KM;
}

/**
 * Huts like the one at `like`, best first, without those in `listed`. `driveMinutes` tells the drive
 * to a start, if known. Null when the hut is not rated.
 */
export function similarHuts(
  huts: HutView[],
  like: Place,
  listed: Place[],
  { max = 10, driveMinutes }: { max?: number; driveMinutes?: (lng: number, lat: number) => number | null } = {}
): HutSuggestion[] | null {
  const model = hutViewAt(huts, like);
  if (!model) return null;
  const wanted = traitsOf(model);
  const known = [like, ...listed];
  return huts
    .filter((hut) => hut !== model && isTour(hut) && !known.some((place) => isSamePlace(hut, place)))
    .map((hut) => {
      const traits = traitsOf(hut);
      const apart = Math.sqrt(sumOf((key) => (traits[key] - wanted[key]) ** 2));
      const quality = sumOf((key) => traits[key]);
      const score = (1 - QUALITY_SHARE) * (1 - apart) + QUALITY_SHARE * quality;
      const drive = (hut.start && driveMinutes?.(...hut.start)) ?? 0;
      return { hut, match: Math.round(score * 100), rank: score - (drive / 60) * COST_PER_DRIVE_HOUR };
    })
    .sort((a, b) => b.rank - a.rank)
    .slice(0, max)
    .map(({ hut, match }) => ({ hut, match }));
}

export const hutViewsUrl = (): string => `${import.meta.env.BASE_URL}places/hut-views.json`;

let loading: Promise<HutView[]> | null = null;

/** Loads the ratings once, from the saved copy when there is no internet. Asks again after a failure. */
export function loadHutViews(): Promise<HutView[]> {
  loading ??= (async () => {
    const url = hutViewsUrl();
    const res = await fetch(url).catch(async (err: unknown) => {
      const saved = typeof caches === 'undefined' ? undefined : await caches.match(url);
      if (!saved) throw err;
      return saved;
    });
    if (!res.ok) throw new Error(`Hut ratings: HTTP ${res.status}`);
    return (await res.json()) as HutView[];
  })().catch((err: unknown) => {
    loading = null;
    throw err;
  });
  return loading;
}
