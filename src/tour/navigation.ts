import { haversineMeters } from '../data/dem';
import type { TourProfilePoint } from '../types';
import { scheduleTour } from './planner';

type Line = Array<{ lng: number; lat: number; elevation: number }>;

/** Farther away than this from the line counts as off the route. */
const OFF_ROUTE_M = 80;
/** Two parts of the route that are about as near as each other can both be the right one. */
const LIKE_NEAR_M = 30;
/** A position less exact than this does not move the progress on. */
const EXACT_M = 100;
/** Going back along the route is less likely than going on. */
const BACKWARD_COST = 3;
const CLIMB_STEP_M = 3;

/** A stretch this long, by the plan, tells the real pace. */
const STRETCH_MIN = 5;
/** Whoever takes this many times the planned time is resting, not walking. */
const REST_FACTOR = 3;
/** Nobody walks this many times as fast as planned. It was a lift, or a jump of the position. */
const LIFT_FACTOR = 4;
const REST_AFTER_MIN = 10;
/** The plan counts like this much walking, so that the first stretches change little. */
const PLAN_WEIGHT_MIN = 30;

export interface GpsFix {
  lng: number;
  lat: number;
  accuracyM: number;
}

/** What is left of the part that is being walked: the way to the goal, or the way back. */
export interface RouteStatus {
  isWayBack: boolean;
  /** Distance from the line, or null while on it. */
  offRouteM: number | null;
  /** Place on the drawn line, from its start. */
  lineM: number;
  doneM: number;
  totalM: number;
  climbedM: number;
  climbM: number;
  descendedM: number;
  descentM: number;
  /** Of walking at the own pace so far, and of breaks. */
  leftMin: number;
}

/** What the real pace is measured from. */
export interface WalkLog {
  /** Where the current stretch began. */
  from: { meters: number; timeMs: number } | null;
  /** Finished stretches: begin and end in metres, and the real minutes. */
  stretches: Array<[fromM: number, toM: number, minutes: number]>;
}

/** Finds the own place on a tour and what is left of it. */
export class RouteNavigator {
  /** The line, and for a tour out and back the same points again in reverse. */
  private readonly points: Line;
  private readonly meters: Float64Array;
  private readonly climb: Float64Array;
  private readonly descent: Float64Array;
  private minutes!: Float64Array;
  /** Without the breaks. */
  private walking!: Float64Array;
  /** Last point of the way there. */
  private readonly goal: number;
  private at: { meters: number; offM: number } | null = null;
  private lastFix: GpsFix | null = null;

  /** `furthestM` and `walk` are from an earlier visit. The progress runs along the way there and back. */
  constructor(
    line: Line,
    readonly hasWayBack: boolean,
    private readonly isSki: boolean,
    public furthestM = 0,
    readonly walk: WalkLog = { from: null, stretches: [] }
  ) {
    this.points = hasWayBack ? [...line, ...line.slice(0, -1).reverse()] : line;
    this.goal = line.length - 1;
    const n = this.points.length;
    this.meters = new Float64Array(n);
    this.climb = new Float64Array(n);
    this.descent = new Float64Array(n);
    // Small bumps in the height data are no climb, like in the numbers of the whole tour
    let anchor = line[0].elevation;
    for (let i = 1; i < n; i++) {
      const [a, b] = [this.points[i - 1], this.points[i]];
      this.meters[i] = this.meters[i - 1] + haversineMeters(a.lat, a.lng, b.lat, b.lng);
      const step = b.elevation - anchor;
      const counts = Math.abs(step) >= CLIMB_STEP_M || i === this.goal || i === n - 1;
      this.climb[i] = this.climb[i - 1] + (counts ? Math.max(0, step) : 0);
      this.descent[i] = this.descent[i - 1] + (counts ? Math.max(0, -step) : 0);
      if (counts) anchor = b.elevation;
    }
    this.updateTimes();
  }

  /** After the walking speeds in the settings changed. */
  updateTimes(): void {
    const profile = this.points
      .slice(0, this.goal + 1)
      .map(({ elevation }, i) => ({ distanceM: this.meters[i], elevation }));
    const schedule = scheduleTour(profile, { isSki: this.isSki, isOutAndBack: this.hasWayBack });
    this.minutes = schedule.passMin;
    this.walking = schedule.walkMin;
  }

  update(fix: GpsFix, timeMs = Date.now()): RouteStatus {
    this.lastFix = fix;
    const near = this.nearParts(fix);
    const cost = (m: number) => (m >= this.furthestM ? m - this.furthestM : (this.furthestM - m) * BACKWARD_COST);
    this.at = near.reduce((best, p) => (cost(p.meters) < cost(best.meters) ? p : best));
    if (fix.accuracyM <= EXACT_M && this.at.offM <= Math.max(OFF_ROUTE_M, fix.accuracyM)) {
      this.furthestM = Math.max(this.furthestM, this.at.meters);
      this.measurePace(timeMs);
    }
    return this.status()!;
  }

  private measurePace(timeMs: number): void {
    const { walk, furthestM } = this;
    const begin = () => (walk.from = { meters: furthestM, timeMs });
    if (!walk.from) return void begin();
    const { meters } = walk.from;
    const planned = this.between(this.walking, meters, furthestM);
    const breaks = this.between(this.minutes, meters, furthestM) - planned;
    const passed = (timeMs - walk.from.timeMs) / 60_000;
    // Planned breaks may have been taken while the app was closed
    const minutes = passed > planned ? Math.max(planned, passed - breaks) : passed;
    if (minutes >= REST_AFTER_MIN && minutes > planned * REST_FACTOR) begin();
    else if (planned >= STRETCH_MIN) {
      if (minutes * LIFT_FACTOR >= planned) walk.stretches.push([meters, furthestM, minutes]);
      begin();
    }
  }

  /** Real time over planned time, above 1 for slower than planned. */
  private paceFactor(): number {
    let [real, planned] = [PLAN_WEIGHT_MIN, PLAN_WEIGHT_MIN];
    for (const [from, to, minutes] of this.walk.stretches) {
      real += minutes;
      planned += this.between(this.walking, from, to);
    }
    return real / planned;
  }

  /** For when the app has the direction wrong, such as after it was closed at the top. */
  setWayBack(isWayBack: boolean): void {
    if (!this.hasWayBack) return;
    const goalM = this.meters[this.goal];
    const lineM = this.status()?.lineM ?? 0;
    this.furthestM = isWayBack ? 2 * goalM - lineM : lineM;
    this.walk.from = null;
    if (this.lastFix) this.update(this.lastFix);
  }

  /** Null until there is a position. */
  status(): RouteStatus | null {
    if (!this.at) return null;
    const { meters, offM } = this.at;
    const { goal } = this;
    const goalM = this.meters[goal];
    const isWayBack = this.hasWayBack && meters > goalM;
    const [first, last] = isWayBack ? [goal, this.points.length - 1] : [0, goal];
    const now = (values: Float64Array) => this.valueAt(values, meters);
    const accuracyM = this.lastFix?.accuracyM ?? 0;
    const walkLeft = Math.max(0, this.walking[last] - now(this.walking));
    const breaksLeft = Math.max(0, this.minutes[last] - now(this.minutes) - walkLeft);
    return {
      isWayBack,
      offRouteM: offM > Math.max(OFF_ROUTE_M, accuracyM) ? offM : null,
      lineM: isWayBack ? 2 * goalM - meters : meters,
      doneM: meters - this.meters[first],
      totalM: this.meters[last] - this.meters[first],
      climbedM: now(this.climb) - this.climb[first],
      climbM: this.climb[last] - this.climb[first],
      descendedM: now(this.descent) - this.descent[first],
      descentM: this.descent[last] - this.descent[first],
      leftMin: walkLeft * this.paceFactor() + breaksLeft,
    };
  }

  private between(values: Float64Array, fromM: number, toM: number): number {
    return this.valueAt(values, toM) - this.valueAt(values, fromM);
  }

  private valueAt(values: Float64Array, meters: number): number {
    let i = 1;
    while (i < this.points.length - 1 && this.meters[i] < meters) i++;
    const length = this.meters[i] - this.meters[i - 1];
    const share = length > 0 ? Math.min(1, Math.max(0, (meters - this.meters[i - 1]) / length)) : 1;
    return values[i - 1] + (values[i] - values[i - 1]) * share;
  }

  /** The nearest place on the route, and others that are about as near. */
  private nearParts({ lng, lat }: GpsFix): Array<{ meters: number; offM: number }> {
    const mLat = 111_195;
    const mLng = mLat * Math.cos((lat * Math.PI) / 180);
    const parts: Array<{ meters: number; offM: number }> = [];
    let nearest = Infinity;
    for (let i = 1; i < this.points.length; i++) {
      const [a, b] = [this.points[i - 1], this.points[i]];
      const [ax, ay] = [(a.lng - lng) * mLng, (a.lat - lat) * mLat];
      const [dx, dy] = [(b.lng - a.lng) * mLng, (b.lat - a.lat) * mLat];
      const square = dx * dx + dy * dy;
      const t = square > 0 ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / square)) : 0;
      const offM = Math.hypot(ax + t * dx, ay + t * dy);
      nearest = Math.min(nearest, offM);
      parts.push({ meters: this.meters[i - 1] + t * (this.meters[i] - this.meters[i - 1]), offM });
    }
    const isNearest = (p: { offM: number }, i: number) =>
      p.offM <= (parts[i - 1]?.offM ?? Infinity) && p.offM <= (parts[i + 1]?.offM ?? Infinity);
    return parts.filter((p, i) => p.offM <= nearest + LIKE_NEAR_M && isNearest(p, i));
  }
}

/** Height of a profile at a distance, for the mark of the own place. */
export function profileHeightAt(profile: TourProfilePoint[], meters: number): number {
  const i = Math.max(1, profile.findIndex((p) => p.distanceM >= meters));
  const [a, b] = [profile[i - 1], profile[i] ?? profile[i - 1]];
  const length = b.distanceM - a.distanceM;
  const share = length > 0 ? Math.min(1, Math.max(0, (meters - a.distanceM) / length)) : 0;
  return a.elevation + (b.elevation - a.elevation) * share;
}

const STORAGE_KEY = 'mt_navigation_v1';
const RESUME_WITHIN_MS = 36 * 3600_000;

export interface StoredNavigation {
  tourId: string;
  furthestM: number;
  walk?: WalkLog;
  savedAt: number;
}

export function saveNavigation(state: Omit<StoredNavigation, 'savedAt'> | null): void {
  try {
    if (state) localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...state, savedAt: Date.now() }));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Private windows can refuse to store
  }
}

/** The tour that was being walked when the app was closed. Phones end apps in the background. */
export function loadNavigation(): StoredNavigation | null {
  try {
    const state = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as StoredNavigation | null;
    const isValid = typeof state?.tourId === 'string' && Number.isFinite(state.furthestM);
    return isValid && Date.now() - state!.savedAt < RESUME_WITHIN_MS ? state : null;
  } catch {
    return null;
  }
}
