import type { RoutePlan, SavedTour, SeasonMode, TourAttribute, TourGoal, TourWay, TourWaypoint } from '../types';
import { computeTourStats } from './planner';
import type { TrailConnection, TrailNetwork } from './trail-network';

type Place = { lng: number; lat: number };

export interface TourOption {
  plan: RoutePlan;
  /** Of the whole day on the mountain, with the way back. */
  minutes: number;
}

export interface TourBuilderDeps {
  network: TrailNetwork;
  season: () => SeasonMode;
  /** Resolves when drive times are known, or cannot be had. */
  drivesReady: () => Promise<void>;
  driveMinutes: (lng: number, lat: number) => number | null;
  elevationAt: (lng: number, lat: number) => Promise<number | null>;
  onChange: () => void;
}

const GOAL_TAP_M = 300;
const NO_ROUTE = 'No trail from a parking place leads there. Tap a start on the map.';

const toWaypoints = (line: Array<[number, number, number]>): TourWaypoint[] =>
  line.map(([lng, lat, elevation], i) => ({
    id: String(i),
    lng: Math.round(lng * 1e6) / 1e6,
    lat: Math.round(lat * 1e6) / 1e6,
    elevation: Math.round(elevation),
    slopeDeg: 0,
  }));

export function attributesOf(goal: TourGoal, season: SeasonMode): TourAttribute[] {
  const base: TourAttribute = season === 'winter' ? 'ski' : 'hike';
  const { kind } = goal;
  return kind === 'hut' || kind === 'bivy' || kind === 'lake' ? [base, kind] : [base];
}

/**
 * A tour while it is being added, without a GPX file. Either a goal is chosen and the app offers
 * complete routes to it, or points are tapped and the line follows the trails between them.
 */
export class TourBuilder {
  /** Choosing a goal, tapping a line, or nothing. */
  mode: 'off' | 'goal' | 'tap' = 'off';
  goal: TourGoal | null = null;
  options: TourOption[] = [];
  chosen = 0;
  /** What the panel says instead of routes. */
  note = '';
  taps: Place[] = [];
  private legs: TrailConnection[] = [];
  private seq = 0;
  private startSeq = 0;
  /** The search for routes to the goal. */
  private finding = Promise.resolve();
  private queue = Promise.resolve();

  constructor(private readonly deps: TourBuilderDeps) {}

  start(mode: 'goal' | 'tap'): void {
    this.reset();
    this.mode = mode;
    this.deps.onChange();
  }

  stop(): void {
    if (this.mode === 'off') return;
    this.reset();
    this.deps.onChange();
  }

  private reset(): void {
    this.seq++;
    this.mode = 'off';
    this.goal = null;
    this.options = [];
    this.chosen = 0;
    this.note = '';
    this.taps = [];
    this.legs = [];
  }

  /** The line of the chosen route, or the one tapped so far. */
  get line(): Array<[number, number, number]> {
    if (this.mode === 'goal') return this.options[this.chosen]?.plan.line ?? [];
    return this.legs.flatMap((leg, i) => (i === 0 ? leg.line : leg.line.slice(1)));
  }

  /** The other routes on offer, for the map. */
  get otherLines(): Array<Array<[number, number, number]>> {
    return this.options.filter((_, i) => i !== this.chosen).map((o) => o.plan.line);
  }

  get waypoints(): TourWaypoint[] {
    return toWaypoints(this.line);
  }

  /** What the tapped line leads over. */
  get way(): TourWay {
    const { legs } = this;
    const distanceM = legs.reduce((sum, l) => sum + l.distanceM, 0);
    return {
      hasFerrata: legs.some((l) => l.hasFerrata),
      hasGlacier: legs.some((l) => l.hasGlacier),
      offTrailM: legs.reduce((sum, l) => sum + l.offTrailM, 0),
      skiShare: legs.reduce((sum, l) => sum + l.skiShare * l.distanceM, 0) / Math.max(1, distanceM),
    };
  }

  /** True while the last tapped points are not on the line yet. */
  get isConnecting(): boolean {
    return this.mode === 'tap' && this.legs.length < this.taps.length - 1;
  }

  /** `find` may put a better known goal in its place. */
  setGoal(goal: TourGoal, find?: () => Promise<TourGoal | null>): Promise<void> {
    return (this.finding = this.findRoutes(goal, find));
  }

  /** The named goal at a place, or else the place itself. */
  setGoalNear(place: TourGoal): Promise<void> {
    return this.setGoal(place, () => this.deps.network.goalNear(place.lng, place.lat));
  }

  private async findRoutes(goal: TourGoal, find?: () => Promise<TourGoal | null>): Promise<void> {
    if (this.mode !== 'goal') this.reset();
    this.mode = 'goal';
    const seq = ++this.seq;
    this.goal = goal;
    this.options = [];
    this.chosen = 0;
    this.note = 'Finding routes…';
    this.deps.onChange();
    if (find) {
      const found = await find().catch(() => null);
      if (seq !== this.seq) return;
      if (found) {
        this.goal = goal = found;
        this.deps.onChange();
      }
    }
    try {
      const { season, driveMinutes } = this.deps;
      await this.deps.drivesReady();
      const plans = await this.deps.network.routesTo(goal, { season: season(), driveMinutes });
      if (seq !== this.seq) return;
      this.options = plans.map((plan) => this.optionOf(plan));
      this.note = plans.length > 0 ? '' : NO_ROUTE;
    } catch {
      if (seq !== this.seq) return;
      this.note = 'The trails could not be loaded. Try again when online.';
    }
    this.deps.onChange();
  }

  clearGoal(): void {
    this.start('goal');
  }

  choose(index: number): void {
    this.chosen = index;
    this.deps.onChange();
  }

  /** A tap on the map: the goal, then other starts for it, or the next point of a tapped line. */
  async tapMap(lng: number, lat: number): Promise<void> {
    if (this.mode === 'tap') return this.addPoint({ lng, lat });
    if (this.mode !== 'goal') return;
    if (!this.goal) {
      const point: TourGoal = { name: 'Point', kind: 'point', lng, lat, elevationM: 0 };
      return this.setGoal(point, async () => {
        const goal = await this.deps.network.goalNear(lng, lat, GOAL_TAP_M).catch(() => null);
        if (goal) return goal;
        const elevationM = (await this.deps.elevationAt(lng, lat)) ?? 0;
        return { ...point, name: `Point ${Math.round(elevationM)} m`, elevationM };
      });
    }
    // The routes on their way are kept, and the start tapped last joins them
    const { seq } = this;
    const startSeq = ++this.startSeq;
    const isWanted = () => seq === this.seq && startSeq === this.startSeq;
    await this.finding;
    if (!isWanted()) return;
    this.note = 'Finding a route…';
    this.deps.onChange();
    const plan = await this.deps.network
      .routeFrom({ lng, lat }, this.goal, { season: this.deps.season() })
      .catch(() => null);
    if (!isWanted()) return;
    this.note = plan ? '' : 'No trail from there to the goal.';
    if (plan) {
      this.options = [this.optionOf(plan), ...this.options];
      this.chosen = 0;
    }
    this.deps.onChange();
  }

  /** Quick taps are worked off one after the other. */
  private addPoint(to: Place): Promise<void> {
    const from = this.taps.at(-1);
    this.taps = [...this.taps, to];
    this.note = '';
    this.deps.onChange();
    if (!from) return Promise.resolve();
    const seq = this.seq;
    const isWanted = () => seq === this.seq && this.taps.includes(to);
    this.queue = this.queue.then(async () => {
      if (!isWanted()) return;
      const leg = await this.deps.network.connect(from, to, { season: this.deps.season() }).catch(() => null);
      if (!isWanted()) return;
      if (leg) this.legs = [...this.legs, leg];
      else {
        this.taps = this.taps.slice(0, this.taps.indexOf(to));
        this.note = 'The trails could not be loaded. Try again when online.';
      }
      this.deps.onChange();
    });
    return this.queue;
  }

  undo(): void {
    this.taps = this.taps.slice(0, -1);
    this.legs = this.legs.slice(0, Math.max(0, this.taps.length - 1));
    this.deps.onChange();
  }

  backToStart(): Promise<void> {
    return this.addPoint({ ...this.taps[0] });
  }

  private optionOf(plan: RoutePlan): TourOption {
    const waypoints = toWaypoints(plan.line);
    const stats = computeTourStats(waypoints, [], { route: plan, isSki: this.deps.season() === 'winter' });
    return { plan, minutes: stats.estimatedMinutes };
  }

  driveTo({ plan }: TourOption): number | null {
    return this.deps.driveMinutes(plan.start.lng, plan.start.lat);
  }

  /** The tour to save, or null while there is no line. */
  build(name = '', attributes: TourAttribute[] = []): SavedTour | null {
    const { waypoints } = this;
    if (waypoints.length < 2 || this.isConnecting) return null;
    const base = { id: `tour-${Date.now()}`, waypoints, createdAt: Date.now() };
    if (this.mode === 'tap') return { ...base, name, attributes, way: this.way };
    const { line, distanceM, ascentM, descentM, ...route } = this.options[this.chosen].plan;
    return {
      ...base,
      name: route.goal.name,
      region: route.start.name,
      attributes: attributesOf(route.goal, this.deps.season()),
      route,
    };
  }
}
