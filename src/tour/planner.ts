import { haversineMeters } from '../data/dem';
import type { PaceSettings, SavedTour, SeasonMode, TourProfilePoint, TourRoute, TourStats, TourWaypoint } from '../types';
import { RULES } from './tour-rules';

const ELEVATION_SMOOTH_THRESHOLD_M = 3;

export const DEFAULT_PACE: PaceSettings = {
  hikeUp: RULES.pace.hikeUp,
  hikeDown: RULES.pace.hikeDown,
  skiUp: RULES.pace.skiUp,
  skiDown: RULES.pace.skiDown,
  flat: RULES.pace.flat,
  breakMin: RULES.breaks.eachMin,
  topBreakMin: RULES.breaks.atTopMin,
};

let pace = DEFAULT_PACE;

/** Every estimate from now on uses these speeds. */
export function setPace(next: PaceSettings): void {
  pace = next;
}

/** Height along a way. */
export interface WayPoint {
  distanceM: number;
  elevation: number;
}

/** When a tour passes the points of its line, breaks included. */
export interface TourSchedule {
  isOutAndBack: boolean;
  topIndex: number;
  totalMin: number;
  /** Point of the line at each quarter of an hour. */
  steps: Array<{ minute: number; index: number; isBeforeTop: boolean }>;
  /** Minute at each point of the line, and then at each point of the way back. */
  passMin: Float64Array;
  /** The same without the breaks. */
  walkMin: Float64Array;
  /** Minute at which each point is passed for the last time. */
  lastPassMin: Float32Array;
}

/** The numbers of the drawn line, and of the whole day with the way back. */
export interface WholeTourStats extends TourStats {
  /** The line only leads there, and the same way back is part of the `total` values. */
  isOutAndBack: boolean;
  totalDistanceKm: number;
  totalAscentM: number;
  totalDescentM: number;
}

/** Tours that are both count as ski tours in winter. */
export function isSkiTour(tour: Pick<SavedTour, 'attributes'>, season: SeasonMode): boolean {
  const canSki = tour.attributes.includes('ski');
  const canHike = tour.attributes.includes('hike');
  return season === 'winter' ? canSki || !canHike : canSki && !canHike;
}

/** Whether the way back has to be added to a line. A line without a route counts so when it ends at its top. */
export function isOutAndBack(
  line: Array<{ lng: number; lat: number; elevation: number }>,
  route?: Pick<TourRoute, 'isOutAndBack'>
): boolean {
  if (route) return route.isOutAndBack;
  if (line.length < 2) return false;
  const start = line[0];
  const end = line[line.length - 1];
  if (haversineMeters(start.lat, start.lng, end.lat, end.lng) <= RULES.way.loopWithinM) return false;
  const top = line.reduce((max, p) => Math.max(max, p.elevation), -Infinity);
  return end.elevation >= top - RULES.way.topToleranceM;
}

/** The longer one of the times for height and for distance, and half of the other one. */
export function legMinutes(distanceM: number, climbM: number, isSki: boolean): number {
  const isDown = climbM < 0;
  const speed = isSki ? (isDown ? pace.skiDown : pace.skiUp) : isDown ? pace.hikeDown : pace.hikeUp;
  const height = Math.abs(climbM) / speed;
  const distance = distanceM / (isSki && isDown ? RULES.pace.skiDownFlat : pace.flat);
  const hours = Math.max(height, distance) + Math.min(height, distance) / 2;
  return hours * 60;
}

/** Minutes of walking up to each point. Short pieces are joined, so that small bumps add no time. */
function walkMinutes(line: WayPoint[], isSki: boolean): Float64Array {
  const out = new Float64Array(line.length);
  let from = 0;
  for (let i = 1; i < line.length; i++) {
    const length = Math.abs(line[i].distanceM - line[from].distanceM);
    if (length < RULES.pace.legM && i < line.length - 1) continue;
    const minutes = legMinutes(length, line[i].elevation - line[from].elevation, isSki);
    for (let k = from + 1; k <= i; k++) {
      const share = length > 0 ? Math.abs(line[k].distanceM - line[from].distanceM) / length : 1;
      out[k] = out[from] + minutes * share;
    }
    from = i;
  }
  return out;
}

export function scheduleTour(line: WayPoint[], options: { isSki: boolean; isOutAndBack: boolean }): TourSchedule {
  const { isSki, isOutAndBack: hasWayBack } = options;
  const { everyMin } = RULES.breaks;
  const atTopMin = pace.topBreakMin;
  const n = line.length;
  let topIndex = 0;
  for (let i = 1; i < n; i++) if (line[i].elevation > line[topIndex].elevation) topIndex = i;

  const there = walkMinutes(line, isSki);
  const back = hasWayBack ? walkMinutes([...line].reverse(), isSki) : new Float64Array(0);
  const walked = there[n - 1] + (back[n - 1] ?? 0);
  const passes = n + Math.max(0, back.length - 1);
  const lastPassMin = new Float32Array(n);
  const walkMin = Float64Array.from({ length: passes }, (_, pass) =>
    pass < n ? there[pass] : there[n - 1] + back[pass - n + 1]
  );
  const minuteOf = (pass: number) => {
    const walk = walkMin[pass];
    // No break right at the end
    const breaks = Math.floor(Math.min(walk, walked - 1) / everyMin);
    return walk + Math.max(0, breaks) * pace.breakMin + (pass > topIndex ? atTopMin : 0);
  };
  const minutes = Float64Array.from({ length: passes }, (_, pass) => minuteOf(pass));
  const indexOf = (pass: number) => (pass < n ? pass : 2 * (n - 1) - pass);
  minutes.forEach((minute, pass) => (lastPassMin[indexOf(pass)] = minute));

  const totalMin = minutes[passes - 1] + (topIndex === passes - 1 ? atTopMin : 0);
  const steps: TourSchedule['steps'] = [];
  let pass = 0;
  for (let minute = 0; minute < totalMin + 15; minute += 15) {
    const at = Math.min(minute, totalMin);
    while (pass < passes - 1 && minutes[pass + 1] <= at) pass++;
    steps.push({ minute: at, index: indexOf(pass), isBeforeTop: pass <= topIndex });
    if (at === totalMin) break;
  }
  return { isOutAndBack: hasWayBack, topIndex, totalMin, steps, passMin: minutes, walkMin, lastPassMin };
}

export function computeTourStats(
  waypoints: TourWaypoint[],
  profile: TourProfilePoint[],
  options: { route?: Pick<TourRoute, 'isOutAndBack'>; isSki?: boolean } = {}
): WholeTourStats {
  if (waypoints.length === 0) {
    return {
      distanceKm: 0,
      ascentM: 0,
      descentM: 0,
      minElevationM: 0,
      maxElevationM: 0,
      maxSlopeDeg: 0,
      steepPercent30: 0,
      estimatedMinutes: 0,
      isOutAndBack: false,
      totalDistanceKm: 0,
      totalAscentM: 0,
      totalDescentM: 0,
    };
  }

  let pts = profile;
  if (profile.length < 2) {
    let distanceM = 0;
    pts = waypoints.map((w, i) => {
      const prev = waypoints[i - 1];
      if (prev) distanceM += haversineMeters(prev.lat, prev.lng, w.lat, w.lng);
      return { distanceM, lng: w.lng, lat: w.lat, elevation: w.elevation, slopeDeg: w.slopeDeg };
    });
  }

  const totalDistM = pts[pts.length - 1]?.distanceM ?? 0;
  let ascentM = 0;
  let descentM = 0;
  let anchorEle = pts[0].elevation;
  let minEle = pts[0].elevation;
  let maxEle = pts[0].elevation;
  let maxSlope = pts[0].slopeDeg;
  let steepDistM = 0;

  for (let i = 1; i < pts.length; i++) {
    const p = pts[i];
    const prev = pts[i - 1];
    const segDist = Math.max(0, p.distanceM - prev.distanceM);

    if (p.elevation < minEle) minEle = p.elevation;
    if (p.elevation > maxEle) maxEle = p.elevation;
    if (p.slopeDeg > maxSlope) maxSlope = p.slopeDeg;

    const delta = p.elevation - anchorEle;
    if (Math.abs(delta) >= ELEVATION_SMOOTH_THRESHOLD_M) {
      if (delta > 0) ascentM += delta;
      else descentM += -delta;
      anchorEle = p.elevation;
    }

    if (p.slopeDeg >= 30 || prev.slopeDeg >= 30) {
      steepDistM += segDist;
    }
  }

  // Final elevation residual against anchor
  const finalDelta = pts[pts.length - 1].elevation - anchorEle;
  if (finalDelta > 0) ascentM += finalDelta;
  else if (finalDelta < 0) descentM += -finalDelta;

  const distanceKm = totalDistM / 1000;
  const steepPercent30 = totalDistM > 0 ? Math.min(100, (steepDistM / totalDistM) * 100) : 0;
  const hasWayBack = isOutAndBack(pts, options.route);
  const { totalMin } = scheduleTour(pts, { isSki: options.isSki ?? false, isOutAndBack: hasWayBack });

  return {
    distanceKm,
    ascentM: Math.round(ascentM),
    descentM: Math.round(descentM),
    minElevationM: Math.round(minEle),
    maxElevationM: Math.round(maxEle),
    maxSlopeDeg: Math.round(maxSlope * 10) / 10,
    steepPercent30: Math.round(steepPercent30),
    estimatedMinutes: pts.length > 1 ? Math.round(totalMin) : 0,
    isOutAndBack: hasWayBack,
    totalDistanceKm: distanceKm * (hasWayBack ? 2 : 1),
    totalAscentM: Math.round(ascentM + (hasWayBack ? descentM : 0)),
    totalDescentM: Math.round(descentM + (hasWayBack ? ascentM : 0)),
  };
}

export function formatDuration(minutes: number): string {
  if (minutes <= 0) return '0m';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}
