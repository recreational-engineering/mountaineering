import type { TourAttribute } from '../types';

/** Ratings and facts of a hut, from Max's hut database or entered in the app. */
export interface HutFacts {
  /** 0 to 3 */
  food: number | null;
  /** View, 0 to 3 */
  pano: number | null;
  perks: string[];
  altitudeM: number;
  climbM: number | null;
  distanceKm: number | null;
  /** From Munich, one way. */
  driveH: number | null;
  /** File in `public/huts/`, or a full address. */
  photo?: string;
  /** Shown small in the opened card. Missing where nobody knows it. */
  photoCredit?: string;
  website?: string;
}

/**
 * One tour of the list. The bundled ones are in `public/huts/catalog.json`, the ones that people
 * saved from the app in `tours.json` on the branch `tour-data`. Both files hold `{ version: 1, tours }`.
 */
export interface CatalogTour {
  /** Lower case letters, digits and dashes. A later entry with the same id replaces an earlier one. */
  id: string;
  name: string;
  attributes: TourAttribute[];
  /** The hut or summit. */
  goal: { lng: number; lat: number; elevationM: number };
  hut?: HutFacts;
  /** From the start to the goal, or a whole loop. Missing where no trail is known. [lng, lat, elevation in m] */
  line?: Array<[number, number, number]>;
  startName?: string;
  /** False for loops and one-way routes. */
  isOutAndBack?: boolean;
  /** What to know about the line before taking it. */
  way?: CatalogWay;
}

export interface CatalogWay {
  /** Highest grade on the SAC hiking scale, 1 to 6, or 0 where no part has a grade. */
  sacGrade: number;
  hasGlacier: boolean;
  hasFerrata: boolean;
}

export interface CatalogFile {
  version: 1;
  tours: CatalogTour[];
}

export interface CostBenefit {
  benefit: number;
  effort: number;
  /** Benefit divided by effort. The higher, the more the tour is worth its effort. */
  score: number;
  /** What the benefit is made of. */
  parts: { view: number; altitude: number; food: number; water: number };
}

/** Same formulas as in the hut database. Null while a value is missing. */
export function costBenefit(hut: HutFacts): CostBenefit | null {
  const { food, pano, perks, altitudeM, climbM, distanceKm, driveH } = hut;
  if (food === null || pano === null || !climbM || !distanceKm || !driveH) return null;
  const parts = {
    view: pano * 3,
    altitude: altitudeM / 2500,
    food: food / 4,
    water: (perks.includes('Lake') ? 0.25 : 0) + (perks.includes('River') ? 0.25 : 0),
  };
  const benefit = parts.view + parts.altitude + parts.food + parts.water;
  const effort = ((climbM / 1000) * 4 * distanceKm * driveH) / 40;
  return { benefit, effort, score: benefit / effort, parts };
}
