import type { RoutePlan, SavedTour, SeasonMode, TourAttribute, TourGoal, TourWay, TourWaypoint } from '../types';
import { computeTourStats } from './planner';
import type { TrailConnection, TrailNetwork } from './trail-network';

type Place = { lng: number; lat: number };

/** A start, waypoint or destination that the line leads over. */
export interface RoutePoint extends Place {
  /** Empty for a place on the map without a name. */
  name: string;
  /** What is there, if it is a peak, hut, saddle or lake. */
  goal?: TourGoal;
}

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
/** Taps this close to a peak, hut, saddle or lake get its name. */
const NAME_TAP_M = 100;
const NO_ROUTE = 'No trail from a parking place leads there. Tap a start on the map.';

const wayKey = (a: Place, b: Place) => `${a.lng},${a.lat}>${b.lng},${b.lat}`;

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
 * A tour while it is being created, without a GPX file. It starts with waypoints, and the line follows
 * the trails between them. For a single waypoint the app can also offer complete routes to it.
 */
export class TourBuilder {
  /** Choosing one of the routes to a goal, setting waypoints, or nothing. */
  mode: 'off' | 'goal' | 'tap' = 'off';
  goal: TourGoal | null = null;
  options: TourOption[] = [];
  chosen = 0;
  /** What the panel says instead of routes. */
  note = '';
  taps: RoutePoint[] = [];
  /** Ways between two points that are known, so that another order looks only for the new ones. */
  private ways = new Map<string, TrailConnection>();
  private seq = 0;
  private startSeq = 0;
  /** The search for routes to the goal. */
  private finding = Promise.resolve();
  private queue = Promise.resolve();

  constructor(private readonly deps: TourBuilderDeps) {}

  /** Begins without any waypoint. */
  start(): void {
    this.reset();
    this.mode = 'tap';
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
    this.ways.clear();
  }

  /** The ways between the points, up to the first one that is still looked for. */
  private get legs(): TrailConnection[] {
    const out: TrailConnection[] = [];
    for (let i = 1; i < this.taps.length; i++) {
      const way = this.ways.get(wayKey(this.taps[i - 1], this.taps[i]));
      if (!way) break;
      out.push(way);
    }
    return out;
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

  /** Looks for complete routes to the only waypoint. */
  suggestRoutes(): Promise<void> {
    const [point] = this.taps;
    if (!point) return Promise.resolve();
    if (point.goal) return this.setGoal(point.goal);
    const { lng, lat } = point;
    const place: TourGoal = { name: 'Point', kind: 'point', lng, lat, elevationM: 0 };
    return this.setGoal(place, async () => {
      const goal = await this.deps.network.goalNear(lng, lat, GOAL_TAP_M).catch(() => null);
      if (goal) return goal;
      const elevationM = (await this.deps.elevationAt(lng, lat)) ?? 0;
      return { ...place, name: `Point ${Math.round(elevationM)} m`, elevationM };
    });
  }

  /** Back from the routes to the waypoints, with the goal as the first of them. */
  editWaypoints(): Promise<void> {
    const { goal } = this;
    this.start();
    return goal ? this.addPoint({ lng: goal.lng, lat: goal.lat, name: goal.name, goal }) : Promise.resolve();
  }

  choose(index: number): void {
    this.chosen = index;
    this.deps.onChange();
  }

  /** A tap on the map: the next waypoint, or another start for the routes to the goal. */
  async tapMap(lng: number, lat: number): Promise<void> {
    if (this.mode === 'tap') return this.addTapped(lng, lat);
    if (this.mode !== 'goal' || !this.goal) return;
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

  private async addTapped(lng: number, lat: number): Promise<void> {
    const point: RoutePoint = { lng, lat, name: '' };
    const added = this.addPoint(point);
    const near = await this.deps.network.goalNear(lng, lat, NAME_TAP_M).catch(() => null);
    if (near && this.taps.includes(point)) {
      point.name = near.name;
      point.goal = near;
      this.deps.onChange();
    }
    return added;
  }

  /** Makes a place the new destination. The one before becomes a waypoint. */
  addPoint(point: RoutePoint): Promise<void> {
    this.taps = [...this.taps, point];
    return this.connectPoints();
  }

  /** Looks for the missing ways one after the other, also when points are added quickly. */
  private connectPoints(): Promise<void> {
    this.note = '';
    this.deps.onChange();
    const seq = this.seq;
    this.queue = this.queue.then(async () => {
      while (seq === this.seq && this.isConnecting) {
        const at = this.legs.length;
        const [from, to] = [this.taps[at], this.taps[at + 1]];
        const way = await this.deps.network.connect(from, to, { season: this.deps.season() }).catch(() => null);
        if (seq !== this.seq) return;
        if (way) this.ways.set(wayKey(from, to), way);
        else if (this.taps.includes(to)) {
          this.taps = this.taps.slice(0, this.taps.indexOf(to));
          this.note = 'The trails could not be loaded. Try again when online.';
        }
        this.deps.onChange();
      }
    });
    return this.queue;
  }

  undo(): void {
    this.taps = this.taps.slice(0, -1);
    this.deps.onChange();
  }

  removePoint(index: number): Promise<void> {
    this.taps = this.taps.filter((_, i) => i !== index);
    return this.connectPoints();
  }

  /** Swaps a point with the one before it. */
  movePointUp(index: number): Promise<void> {
    const taps = [...this.taps];
    if (index < 1 || index >= taps.length) return Promise.resolve();
    [taps[index - 1], taps[index]] = [taps[index], taps[index - 1]];
    this.taps = taps;
    return this.connectPoints();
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
