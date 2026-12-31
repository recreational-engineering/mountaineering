import { isBulletinForDay, type AvalancheService } from '../data/avalanche';
import { aspectDegToCardinal } from '../data/dem';
import { blendRegionsAtPoint, computeDce, computeSlabs1LR } from '../data/slabs';
import type { SlabsRegionSummary } from '../types';
import type { Pacer } from './pacer';
import { RULES } from './tour-rules';
import type { Slope, TourTerrain } from './tour-terrain';

export type RankingAvalanche = Pick<
  AvalancheService,
  'getAllBulletins' | 'getSlabsRegionSummaries' | 'lookupAtPoint' | 'getVersion'
>;

/** Index 0 is the morning, index 1 the worse one of morning and afternoon. */
type Periods<T> = [T, T];

interface StationDanger {
  isKnown: boolean;
  /** Highest whole level of the bulletin, as published. */
  official: number;
  levels: Periods<number>;
  criticalElevationM: number | null;
  direction: SlabsRegionSummary['elevationDirection'];
  aspectWeights: Float32Array;
}

interface PlaceDanger {
  index: number;
  exposure: Periods<number>;
  /** Danger level whose slope limit is passed there, 0 for none. */
  steepAtLevel: Periods<number>;
}

/** What the bulletins of a day say about a tour, before a starting time is chosen. */
export interface TourDanger {
  stations: StationDanger[];
  places: PlaceDanger[];
  /** False where a part that matters has no bulletin for the day. */
  hasBulletin: boolean;
  hasSteep: boolean;
  steepestDeg: number;
}

/** The avalanche danger of a tour at a starting time. */
export interface ExposureOnTour {
  /** 0 to 1, over the riskiest part. */
  exposure: number;
  /** Whole level that applies while the party is there, 0 without a bulletin. */
  level: number;
  /** The highest danger level whose slope limit the tour passes for a while, 0 for none. */
  steepAtLevel: number;
  hasBulletin: boolean;
  hasSteep: boolean;
  /** For example "38° N", or null where no slope is steep. */
  steepest: string | null;
  /** As published, for the text. */
  officialLevel: number;
}

const { avalanche: A } = RULES;

function dangerAt(
  lng: number,
  lat: number,
  date: string,
  regions: SlabsRegionSummary[],
  service: RankingAvalanche
): StationDanger {
  const own = service.lookupAtPoint(lng, lat);
  if (!own || own.maxLevel <= 0 || !isBulletinForDay(own, date)) {
    return {
      isKnown: false,
      official: 0,
      levels: [A.assumedLevel, A.assumedLevel],
      criticalElevationM: null,
      direction: 'all',
      aspectWeights: new Float32Array(8).fill(1),
    };
  }
  const am = blendRegionsAtPoint(regions, lng, lat, 'am');
  const pm = blendRegionsAtPoint(regions, lng, lat, 'pm');
  // Next to a border the neighbour counts too, but never makes the own region milder
  const morning = Math.max(am?.dangerLevel ?? 0, own.amLevel ?? own.numericDL);
  const afternoon = Math.max(pm?.dangerLevel ?? 0, own.pmLevel ?? own.numericDL);
  const blended = am ?? pm;
  return {
    isKnown: true,
    official: own.maxLevel,
    levels: [morning, Math.max(morning, afternoon)],
    criticalElevationM: blended ? blended.criticalElevationM : own.criticalElevationM,
    direction: blended ? blended.elevationDirection : own.elevationDirection,
    aspectWeights: blended ? blended.aspectWeights : new Float32Array(8).fill(1),
  };
}

function rateSlope(slope: Slope, at: StationDanger, period: 0 | 1, isAbove: boolean) {
  const milder = isAbove ? A.aboveLevelsMilder : 0;
  const dceM = computeDce(slope.elevationM, at.criticalElevationM, at.direction);
  const aof = slope.aspects.reduce((sum, share, s) => sum + share * at.aspectWeights[s], 0);
  const counts = Math.max(0, Math.min(1, (slope.deg - A.gentleDeg) / (A.steepDeg - A.gentleDeg)));
  const { exposureScore } = computeSlabs1LR({
    msa40Deg: slope.deg,
    elevationM: slope.elevationM,
    dangerLevel: Math.max(1, at.levels[period] - milder),
    dceM,
    aof,
  });
  const isOutside = dceM < 0 || aof < 0.25;
  const limitLevel = Math.round(at.levels[period]) - milder - (isOutside ? 1 : 0);
  const maxDeg = A.maxDegAtLevel[limitLevel] ?? Infinity;
  return { exposure: exposureScore * counts, steepAtLevel: at.isKnown && slope.deg >= maxDeg ? limitLevel : 0 };
}

export async function assessTourDanger(
  terrain: TourTerrain,
  date: string,
  service: RankingAvalanche,
  pacer: Pacer
): Promise<TourDanger> {
  const { lng, lat, stations: at, stationOf, steep, topIndex, stepM } = terrain;
  const valid = new Set(service.getAllBulletins().filter((b) => isBulletinForDay(b, date)).map((b) => b.regionId));
  const regions = service.getSlabsRegionSummaries().filter((r) => valid.has(r.id));
  const stations: StationDanger[] = [];
  for (const i of at) {
    stations.push(dangerAt(lng[i], lat[i], date, regions, service));
    await pacer.rest();
  }
  let steepestDeg = 0;
  let steepPoints = 0;
  const places = steep.map(({ index, near, above }): PlaceDanger => {
    const danger = stations[stationOf[index]];
    steepestDeg = Math.max(steepestDeg, near?.deg ?? 0, above?.deg ?? 0);
    if (above || (near && near.deg >= A.steepDeg)) steepPoints++;
    const rate = (period: 0 | 1) => {
      const parts = [near && rateSlope(near, danger, period, false), above && rateSlope(above, danger, period, true)];
      return {
        exposure: Math.max(...parts.map((p) => (p ? p.exposure : 0))),
        steepAtLevel: Math.max(...parts.map((p) => (p ? p.steepAtLevel : 0))),
      };
    };
    const [morning, day] = [rate(0), rate(1)];
    return { index, exposure: [morning.exposure, day.exposure], steepAtLevel: [morning.steepAtLevel, day.steepAtLevel] };
  });
  await pacer.rest();
  const needed = new Set([topIndex, ...steep.map((p) => p.index)].map((i) => stationOf[i]));
  return {
    stations,
    places,
    hasBulletin: [...needed].every((k) => stations[k].isKnown),
    hasSteep: steepPoints * stepM >= A.minLengthM - 1,
    steepestDeg,
  };
}

/** `isLate` tells whether a point is passed at noon or later. */
export function exposureOnTour(
  danger: TourDanger,
  terrain: TourTerrain,
  isLate: (index: number) => boolean
): ExposureOnTour {
  const { stepM, stations, stationOf, steep } = terrain;
  const wanted = Math.max(1, Math.round(A.riskiestM / Math.max(stepM, 1)));
  const riskiest: number[] = [];
  let worst = -1;
  let worstPlace = -1;
  /** Places by the level whose limit they pass. */
  const steepAt = new Uint16Array(6);
  danger.places.forEach((place, k) => {
    const period = isLate(place.index) ? 1 : 0;
    const e = place.exposure[period];
    if (e > worst) [worst, worstPlace] = [e, k];
    for (let l = 1; l <= place.steepAtLevel[period]; l++) steepAt[l]++;
    if (riskiest.length === wanted && e <= riskiest[0]) return;
    // Kept in order, the lowest first
    let at = riskiest.length;
    while (at > 0 && riskiest[at - 1] > e) at--;
    riskiest.splice(at, 0, e);
    if (riskiest.length > wanted) riskiest.shift();
  });
  let level = 0;
  stations.forEach((i, k) => {
    const s = danger.stations[k];
    if (s.isKnown) level = Math.max(level, Math.round(s.levels[isLate(i) ? 1 : 0]));
  });

  let steepest: string | null = null;
  let officialLevel = Math.max(...danger.stations.map((s) => s.official));
  if (danger.hasSteep) {
    const { index, near, above } = steep[worstPlace];
    const isAbove = !near || (above !== null && above.deg > near.deg && near.deg < A.steepDeg);
    const slope = isAbove ? above! : near;
    steepest = `${Math.round(slope.deg)}° ${aspectDegToCardinal(slope.aspectDeg)}${isAbove ? ' above' : ''}`;
    officialLevel = danger.stations[stationOf[index]].official || officialLevel;
  }
  return {
    exposure: riskiest.reduce((a, b) => a + b, 0) / wanted,
    level,
    steepAtLevel: steepAt.reduce((most, count, l) => (count > 0 && count * stepM >= A.minLengthM - 1 ? l : most), 0),
    hasBulletin: danger.hasBulletin,
    hasSteep: danger.hasSteep,
    steepest,
    officialLevel,
  };
}
