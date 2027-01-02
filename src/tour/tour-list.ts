import type { TourAttribute } from '../types';
import { costBenefit, type CatalogTour } from './catalog';
import type { HutPhoto } from './hut-photos';

export interface TourListItem {
  tour: CatalogTour;
  /** For a hut without an own photo. Missing while none is known. */
  photo?: HutPhoto | null;
  /** 0 to 100 for the chosen day. Null while not known. */
  weather: number | null;
  /** Better places first, for tours that cannot be compared by the number alone. 0 for a full rating. */
  weatherGroup?: number;
  /** Short, may be empty. */
  weatherReason: string;
  /** The weather is still being computed. */
  isRating: boolean;
  /** One way from home. */
  driveMinutes: number | null;
  climbM: number | null;
  distanceKm: number | null;
  durationMin: number | null;
  /** Only on this device, not on GitHub yet. */
  isPending: boolean;
}

export type TourListSort = 'weather' | 'benefit' | 'climb' | 'drive';

export interface TourListState {
  /** A tour has to have all of them. Empty shows every tour. */
  attributes: Set<TourAttribute>;
  sort: TourListSort;
  /** Null switches a limit off. */
  maxClimbM: number | null;
  maxDriveMin: number | null;
  minBenefit: number | null;
  withWeather: boolean;
}

export const DEFAULT_TOUR_LIST_STATE: Readonly<TourListState> = {
  attributes: new Set<TourAttribute>(),
  sort: 'weather',
  maxClimbM: null,
  maxDriveMin: null,
  minBenefit: null,
  withWeather: true,
};

export function benefitScore(item: TourListItem): number | null {
  return item.tour.hut ? (costBenefit(item.tour.hut)?.score ?? null) : null;
}

/** Without the weather there is nothing to sort by it. The choice itself stays for when it is back. */
export function effectiveSort(state: TourListState): TourListSort {
  return state.sort === 'weather' && !state.withWeather ? 'benefit' : state.sort;
}

export function activeFilterCount(state: TourListState): number {
  return [state.maxClimbM, state.maxDriveMin, state.minBenefit].filter((limit) => limit !== null).length;
}

const SORTS: Record<TourListSort, { value: (item: TourListItem) => number | null; highFirst: boolean }> = {
  weather: { value: (i) => (i.weather === null ? null : i.weather - 1000 * (i.weatherGroup ?? 0)), highFirst: true },
  benefit: { value: benefitScore, highFirst: true },
  climb: { value: (i) => i.climbM, highFirst: false },
  drive: { value: (i) => i.driveMinutes, highFirst: false },
};

/** The tours that match, in order. An unknown value does not pass a limit and sorts last. */
export function visibleTours(items: TourListItem[], state: TourListState): TourListItem[] {
  const { attributes, maxClimbM, maxDriveMin, minBenefit } = state;
  const isWithin = (value: number | null, max: number | null) => max === null || (value !== null && value <= max);
  const { value, highFirst } = SORTS[effectiveSort(state)];
  return items
    .filter(
      (item) =>
        [...attributes].every((a) => item.tour.attributes.includes(a)) &&
        isWithin(item.climbM, maxClimbM) &&
        isWithin(item.driveMinutes, maxDriveMin) &&
        (minBenefit === null || (benefitScore(item) ?? -1) >= minBenefit)
    )
    .map((item) => ({ item, key: value(item) }))
    .sort((a, b) => {
      if (a.key !== b.key) {
        if (a.key === null) return 1;
        if (b.key === null) return -1;
        return highFirst ? b.key - a.key : a.key - b.key;
      }
      return a.item.tour.name.localeCompare(b.item.tour.name);
    })
    .map(({ item }) => item);
}
