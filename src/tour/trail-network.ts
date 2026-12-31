import trailIndex from '../data/trail-tiles-index.json';
import { isDeviceOnline } from '../platform/ios';
import type { RoutePlan, SeasonMode, TourGoal, TourStart } from '../types';

/**
 * Trails, tracks, small roads and ski tour lines of the Alps from OpenStreetMap, bundled with the
 * app as tiles (`scripts/build-trail-network`), and the search for ways through them.
 */
const TILE_ZOOM = 11;
/** Map units per tile and in the whole world. One unit is about 1.6 m in the Alps. */
const TILE_UNITS = 8192;
const WORLD_UNITS = TILE_UNITS * 2 ** TILE_ZOOM;
const FORMAT_VERSION = 1;

const KIND = { path: 0, track: 1, road: 2, ferrata: 3, skitour: 4, piste: 5, mainRoad: 6 } as const;
const BAD_VISIBILITY = 1 << 8;
const ON_GLACIER = 1 << 9;
const kindOf = (attr: number): number => attr & 7;
const sacOf = (attr: number): number => (attr >> 3) & 7;
/** 1 for a ski tour line, 2 for a piste. */
const skiOf = (attr: number): number => (attr >> 6) & 3;
const isRoad = (attr: number): boolean => kindOf(attr) === KIND.road || kindOf(attr) === KIND.mainRoad;

/** In the order of the numbers in the tiles and in goals.bin. */
export const GOAL_KINDS = ['peak', 'hut', 'bivy', 'saddle', 'lake'] as const;

const index: Record<string, number[]> = trailIndex;

export const GOALS_URL = `${import.meta.env.BASE_URL}trails/goals.bin`;
const tileUrl = (x: number, y: number): string => `${import.meta.env.BASE_URL}trails/${x}/${y}.bin`;
const hasTile = (x: number, y: number): boolean => index[x]?.includes(y) ?? false;

type LngLat = { lng: number; lat: number };
type LinePoint = [number, number, number];

/** Map units, with y to the south. */
function toUnits(lng: number, lat: number): [number, number] {
  const s = Math.sin((lat * Math.PI) / 180);
  return [
    ((lng + 180) / 360) * WORLD_UNITS,
    (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * WORLD_UNITS,
  ];
}

function toLngLat(x: number, y: number): [number, number] {
  return [
    (x / WORLD_UNITS) * 360 - 180,
    (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / WORLD_UNITS))) * 180) / Math.PI,
  ];
}

const metersPerUnit = (y: number): number =>
  40075016.686 / WORLD_UNITS / Math.cosh(Math.PI * (1 - (2 * y) / WORLD_UNITS));

function tilesAround(x: number, y: number, radiusM: number): Array<[number, number]> {
  const r = radiusM / metersPerUnit(y);
  const out: Array<[number, number]> = [];
  for (let tx = Math.floor((x - r) / TILE_UNITS); tx <= Math.floor((x + r) / TILE_UNITS); tx++) {
    for (let ty = Math.floor((y - r) / TILE_UNITS); ty <= Math.floor((y + r) / TILE_UNITS); ty++) {
      if (hasTile(tx, ty)) out.push([tx, ty]);
    }
  }
  return out;
}

/** Files to save for a [west, south, east, north] area, with the list of goals. */
export function trailTileUrls(bbox: [number, number, number, number]): string[] {
  const [x0, y0] = toUnits(bbox[0], bbox[3]);
  const [x1, y1] = toUnits(bbox[2], bbox[1]);
  const urls: string[] = [];
  for (let x = Math.floor(x0 / TILE_UNITS); x <= Math.floor(x1 / TILE_UNITS); x++) {
    for (let y = Math.floor(y0 / TILE_UNITS); y <= Math.floor(y1 / TILE_UNITS); y++) {
      if (hasTile(x, y)) urls.push(tileUrl(x, y));
    }
  }
  return [...urls, GOALS_URL];
}

/** Loads one of the files in public/trails, from the saved copy when there is no internet. */
export async function fetchTrailFile(url: string): Promise<ArrayBuffer> {
  const res = await fetch(url).catch(async (err: unknown) => {
    const saved = typeof caches === 'undefined' ? undefined : await caches.match(url);
    if (!saved) throw err;
    return saved;
  });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.arrayBuffer();
}

/** Reads the packed numbers of a file in public/trails. */
export class PackedReader {
  private at = 0;

  private constructor(private readonly bytes: Uint8Array) {}

  static async open(data: ArrayBuffer): Promise<PackedReader> {
    let bytes = new Uint8Array(data);
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'));
      bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    }
    const reader = new PackedReader(bytes);
    // Some servers answer a missing file with their HTML start page
    if (reader.uint() !== FORMAT_VERSION) throw new Error('Not a trail file of this version');
    return reader;
  }

  uint(): number {
    let value = 0;
    let factor = 1;
    for (;;) {
      const byte = this.bytes[this.at++];
      value += (byte & 0x7f) * factor;
      if (byte < 0x80) return value;
      factor *= 128;
    }
  }

  int(): number {
    const v = this.uint();
    return v % 2 === 0 ? v / 2 : -(v + 1) / 2;
  }

  uints(count: number): Int32Array {
    return Int32Array.from({ length: count }, () => this.uint());
  }

  /** Numbers that are stored as the difference from the one before. */
  sums(count: number, start = 0): Int32Array {
    const out = new Int32Array(count);
    for (let i = 0, v = start; i < count; i++) out[i] = v += this.int();
    return out;
  }

  /** The rest of the file, one text per line. */
  lines(): string[] {
    return new TextDecoder().decode(this.bytes.subarray(this.at)).split('\n');
  }
}

interface Trailhead {
  /** Node of the tile. */
  node: number;
  x: number;
  y: number;
  capacity: number;
  name: string;
}

interface Tile {
  /** Number of each node in the whole network. */
  ids: Int32Array;
  x: Int32Array;
  y: Int32Array;
  ele: Float32Array;
  /** Edges from node a to node b, with metres of length, climb and drop. */
  a: Int32Array;
  b: Int32Array;
  attr: Int32Array;
  len: Float32Array;
  up: Float32Array;
  down: Float32Array;
  /** Points between the ends: those of edge i begin at first[i]. */
  first: Int32Array;
  px: Int32Array;
  py: Int32Array;
  pe: Float32Array;
  /** Edges at node n: list[from[n]] to list[from[n + 1] - 1]. */
  from: Int32Array;
  list: Int32Array;
  heads: Trailhead[];
  goals: TourGoal[];
  costs: Partial<Record<SeasonMode, EdgeCosts>>;
}

/** Penalised and real minutes in both directions of each edge. */
interface EdgeCosts {
  cost: [Float32Array, Float32Array];
  minutes: [Float32Array, Float32Array];
}

const ELE_STEP = 2;

async function decodeTile(tx: number, ty: number, data: ArrayBuffer): Promise<Tile> {
  const r = await PackedReader.open(data);
  const [nodes, edges, headCount, goalCount] = r.uints(4);
  const ox = tx * TILE_UNITS;
  const oy = ty * TILE_UNITS;
  const x = r.sums(nodes, ox);
  const y = r.sums(nodes, oy);
  const ele = Float32Array.from(r.sums(nodes), (v) => v * ELE_STEP);
  const a = new Int32Array(edges);
  for (let i = 0, last = 0; i < edges; i++) a[i] = last += r.uint();
  const b = new Int32Array(edges);
  for (let i = 0; i < edges; i++) b[i] = a[i] + r.uint();
  const attr = r.uints(edges);
  const ratio = r.uints(edges);
  const first = new Int32Array(edges + 1);
  for (let i = 0; i < edges; i++) first[i + 1] = first[i] + r.uint();
  const count = first[edges];
  const px = new Int32Array(count);
  const py = new Int32Array(count);
  const pe = new Float32Array(count);
  const readPoints = (out: Int32Array | Float32Array, start: Int32Array | Float32Array, step: number) => {
    for (let i = 0; i < edges; i++) {
      for (let k = first[i], v = start[a[i]]; k < first[i + 1]; k++) out[k] = v += r.int() * step;
    }
  };
  readPoints(px, x, 1);
  readPoints(py, y, 1);
  readPoints(pe, ele, ELE_STEP);

  const len = new Float32Array(edges);
  const up = new Float32Array(edges);
  const down = new Float32Array(edges);
  const scale = metersPerUnit(oy + TILE_UNITS / 2);
  for (let i = 0; i < edges; i++) {
    let lx = x[a[i]];
    let ly = y[a[i]];
    let le = ele[a[i]];
    let l = 0;
    for (let k = first[i]; k <= first[i + 1]; k++) {
      const end = k === first[i + 1];
      const nx = end ? x[b[i]] : px[k];
      const ny = end ? y[b[i]] : py[k];
      const ne = end ? ele[b[i]] : pe[k];
      l += Math.hypot(nx - lx, ny - ly);
      if (ne > le) up[i] += ne - le;
      else down[i] += le - ne;
      lx = nx;
      ly = ny;
      le = ne;
    }
    len[i] = l * scale * (1 + ratio[i] / 100);
  }

  const from = new Int32Array(nodes + 1);
  for (let i = 0; i < edges; i++) {
    from[a[i] + 1]++;
    from[b[i] + 1]++;
  }
  for (let n = 0; n < nodes; n++) from[n + 1] += from[n];
  const next = from.slice();
  const list = new Int32Array(edges * 2);
  for (let i = 0; i < edges; i++) {
    list[next[a[i]]++] = i;
    list[next[b[i]]++] = i;
  }

  const headNode = r.uints(headCount);
  const headX = Array.from({ length: headCount }, () => ox + r.int());
  const headY = Array.from({ length: headCount }, () => oy + r.int());
  const capacity = r.uints(headCount);
  const goals: TourGoal[] = [];
  for (let i = 0; i < goalCount; i++) {
    const kind = GOAL_KINDS[r.uint()];
    const [lng, lat] = toLngLat(ox + r.int(), oy + r.int());
    goals.push({ name: '', kind, lng, lat, elevationM: r.uint() });
  }
  const names = r.lines();
  goals.forEach((g, i) => (g.name = names[headCount + i]));
  const heads = headX.map((hx, i) => ({
    node: headNode[i],
    x: hx,
    y: headY[i],
    capacity: capacity[i],
    name: names[i],
  }));
  return { ids: new Int32Array(nodes), x, y, ele, a, b, attr, len, up, down, first, px, py, pe, from, list, heads, goals, costs: {} };
}

const FLAT_KMH = 4;

/** Climb and descent in metres per hour. */
const PACE: Record<SeasonMode, { up: number; down: number }> = {
  summer: { up: 300, down: 500 },
  winter: { up: 350, down: 500 },
};

/** Walking time by the DIN rule: the longer of level and height time, and half of the other. */
function walkMinutes(m: number, up: number, down: number, season: SeasonMode): number {
  const level = (m / 1000 / FLAT_KMH) * 60;
  const height = (up / PACE[season].up + down / PACE[season].down) * 60;
  return Math.max(level, height) + Math.min(level, height) / 2;
}

const SAC_FACTOR = [1.05, 1, 1, 1.1, 1.5, 2.5, 4];

/** How much a way is avoided: 1 for the best ones. */
function avoidance(attr: number, season: SeasonMode): number {
  const kind = kindOf(attr);
  const sac = sacOf(attr);
  if (season === 'winter') {
    if (kind === KIND.ferrata) return Infinity;
    if (skiOf(attr) === 1) return 1;
    if (skiOf(attr) === 2) return 1.15;
    if (kind === KIND.track) return 1.5;
    if (kind === KIND.road) return 1.7;
    if (kind === KIND.mainRoad) return 2.5;
    return sac >= 5 ? 8 : sac >= 3 ? 3.5 : 2.2;
  }
  const visible = attr & BAD_VISIBILITY ? 1.25 : 1;
  const ice = attr & ON_GLACIER ? 1.3 : 1;
  if (kind === KIND.track) return 1.05;
  if (kind === KIND.road) return 1.3;
  if (kind === KIND.mainRoad) return 2;
  if (kind === KIND.ferrata) return 6;
  if (kind === KIND.skitour) return 4;
  if (kind === KIND.piste) return 1.6;
  return SAC_FACTOR[sac] * visible * ice;
}

function costsOf(tile: Tile, season: SeasonMode): EdgeCosts {
  const known = tile.costs[season];
  if (known) return known;
  const n = tile.a.length;
  const make = (): [Float32Array, Float32Array] => [new Float32Array(n), new Float32Array(n)];
  const out: EdgeCosts = { cost: make(), minutes: make() };
  for (let i = 0; i < n; i++) {
    const attr = tile.attr[i];
    const factor = avoidance(attr, season);
    let extra = 0;
    if (season === 'summer') {
      // Climbing gear and ice cost time and nerves beyond their length
      if (kindOf(attr) === KIND.ferrata) extra = 10 + tile.len[i] * 0.3;
      else if (attr & ON_GLACIER) extra = Math.min(20, tile.len[i] * 0.02);
    }
    for (const back of [0, 1]) {
      const up = back ? tile.down[i] : tile.up[i];
      const down = back ? tile.up[i] : tile.down[i];
      const minutes = walkMinutes(tile.len[i], up, down, season);
      out.minutes[back][i] = minutes;
      out.cost[back][i] = minutes * factor + extra;
    }
  }
  return (tile.costs[season] = out);
}

/** A place on an edge of the network. */
interface Spot {
  tile: number;
  edge: number;
  /** Index of the line point before it, counted from node a, and the share of the way to the next. */
  at: number;
  t: number;
  x: number;
  y: number;
  ele: number;
  /** Metres from the place that was asked for. */
  distM: number;
}

/** Let the browser draw and react to input. */
function pause(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

const PAUSE_AFTER_MS = 12;

/** Nodes in rising order of a number, as a binary heap. */
class Heap {
  private keys = new Float64Array(1024);
  private values = new Int32Array(1024);
  size = 0;

  push(key: number, value: number): void {
    if (this.size === this.keys.length) {
      const keys = new Float64Array(this.size * 2);
      const values = new Int32Array(this.size * 2);
      keys.set(this.keys);
      values.set(this.values);
      this.keys = keys;
      this.values = values;
    }
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.keys[p] <= key) break;
      this.keys[i] = this.keys[p];
      this.values[i] = this.values[p];
      i = p;
    }
    this.keys[i] = key;
    this.values[i] = value;
  }

  get minKey(): number {
    return this.keys[0];
  }

  pop(): number {
    const top = this.values[0];
    const key = this.keys[--this.size];
    const value = this.values[this.size];
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= this.size) break;
      if (c + 1 < this.size && this.keys[c + 1] < this.keys[c]) c++;
      if (this.keys[c] >= key) break;
      this.keys[i] = this.keys[c];
      this.values[i] = this.values[c];
      i = c;
    }
    this.keys[i] = key;
    this.values[i] = value;
    return top;
  }
}

/** One search from a goal outwards, so times are those of walking towards the goal. */
class Search {
  cost = new Float64Array(0);
  minutes = new Float32Array(0);
  meters = new Float32Array(0);
  /** Edge that leads on towards the goal, its tile, and the node behind it. -1 at the goal. */
  viaEdge = new Int32Array(0);
  viaTile = new Int32Array(0);
  next = new Int32Array(0);
  /** Which of the goal's spots the way ends at. */
  spot = new Uint8Array(0);
  done = new Uint8Array(0);
  readonly heap = new Heap();

  ensure(size: number): void {
    if (size <= this.cost.length) return;
    const n = Math.max(size, this.cost.length * 2);
    const grow = <T extends Float64Array | Float32Array | Int32Array | Uint8Array>(from: T, to: T): T => {
      to.set(from);
      return to;
    };
    this.cost = grow(this.cost, new Float64Array(n).fill(Infinity));
    this.minutes = grow(this.minutes, new Float32Array(n));
    this.meters = grow(this.meters, new Float32Array(n));
    this.viaEdge = grow(this.viaEdge, new Int32Array(n).fill(-1));
    this.viaTile = grow(this.viaTile, new Int32Array(n).fill(-1));
    this.next = grow(this.next, new Int32Array(n).fill(-1));
    this.spot = grow(this.spot, new Uint8Array(n));
    this.done = grow(this.done, new Uint8Array(n));
  }
}

interface Limits {
  season: SeasonMode;
  maxCost: number;
  maxMinutes: number;
  maxMeters: number;
  /** Lower bound of the time that is left to a target. */
  heuristic?: (x: number, y: number, ele: number) => number;
  /** Called for each node in rising order of cost. Returns true to end the search. */
  visit?: (node: number, cost: number) => boolean;
}

/** A way through the network from its start to the goal. */
interface Trace {
  pieces: Array<{ tile: number; edge: number; meters: number }>;
  points: Array<[number, number, number]>;
  meters: number;
}

export interface TrailConnection {
  line: LinePoint[];
  onTrail: boolean;
  distanceM: number;
  ascentM: number;
  descentM: number;
  sacGrade: number;
  hasFerrata: boolean;
  hasGlacier: boolean;
  offTrailM: number;
  skiShare: number;
}

const MAX_GOAL_GAP_M = 400;
/** The goal is reached when the trail comes this close. */
const REACHED_M = 15;
const MAX_TAP_GAP_M = 120;
/** Climbing routes, and ski lines in the wrong season, must be this much closer to be meant. */
const ODD_WAY_M = 40;
/** A tap this close to a trail means the trail itself. */
const ON_TRAIL_M = 60;
/** Enough for the way to a high summit that is usually done in two days. */
const MAX_MINUTES = 780;
const MAX_METERS = 35000;
const MAX_SHARED = 0.65;
/** Small bumps in the height data are not climbed. */
const CLIMB_THRESHOLD_M = 8;
const MAX_STEP_M = 100;
const KEEP_TILES = 160;

export class TrailNetwork {
  private tiles: Tile[] = [];
  private byKey = new Map<string, Promise<number>>();
  /** By node number: a tile that has it, and its number there. */
  private nodeTile = new Int32Array(0);
  private nodeLocal = new Int32Array(0);
  private nodeCount = 0;
  /** Nodes on tile borders, by position, with their places in the other tiles. */
  private borderIds = new Map<number, number>();
  private borderPlaces = new Map<number, Array<[number, number]>>();
  /** Searches that use the tiles at this moment. */
  private busy = 0;

  /**
   * `elevationAt` gives terrain heights for straight parts that follow no trail. Without it they get
   * the height of the nearest trail.
   */
  constructor(
    private readonly loadTile: (x: number, y: number) => Promise<ArrayBuffer | null> = (x, y) =>
      fetchTrailFile(tileUrl(x, y)),
    private readonly elevationAt?: (lng: number, lat: number) => Promise<number | null>
  ) {}

  /** Complete routes to the goal from different parking places, the best one first. */
  routesTo(
    goal: TourGoal,
    opts: { season: SeasonMode; driveMinutes?: (lng: number, lat: number) => number | null; max?: number }
  ): Promise<RoutePlan[]> {
    return this.use(async () => {
      const { season } = opts;
      const spots = await this.spotsAt(goal, MAX_GOAL_GAP_M, season);
      const search = this.startSearch(spots, goal, season);
      const headsAt = new Map<number, Array<{ tile: number; head: Trailhead }>>();
      let seenTiles = 0;
      const found: Array<{ node: number; head: Trailhead; score: number }> = [];
      const limits: Limits = { season, maxCost: MAX_MINUTES * 3, maxMinutes: MAX_MINUTES, maxMeters: MAX_METERS };
      limits.visit = (node, cost) => {
        for (; seenTiles < this.tiles.length; seenTiles++) {
          const tile = this.tiles[seenTiles];
          for (const head of tile.heads) {
            const id = tile.ids[head.node];
            const list = headsAt.get(id) ?? [];
            list.push({ tile: seenTiles, head });
            headsAt.set(id, list);
          }
        }
        for (const { head } of headsAt.get(node) ?? []) {
          const drive = opts.driveMinutes?.(...toLngLat(head.x, head.y)) ?? 0;
          // Between two like places the larger one with a name is the safer choice
          const small = (head.name ? 0 : 3) + (head.capacity >= 10 ? 0 : 3);
          found.push({ node, head, score: cost + drive / 2 + small });
        }
        // Starts that are much farther away are of no use
        if (found.length > 0) limits.maxCost = Math.min(limits.maxCost, search.cost[found[0].node] * 2.2 + 60);
        return false;
      };
      await this.run(search, limits);
      found.sort((a, b) => a.score - b.score);
      return this.choose(found, search, spots, goal, season, opts.max ?? 4);
    });
  }

  /** The best way to the goal from a given place. */
  routeFrom(start: LngLat, goal: TourGoal, opts: { season: SeasonMode }): Promise<RoutePlan | null> {
    return this.use(async () => {
      const spots = await this.spotsAt(goal, MAX_GOAL_GAP_M, opts.season);
      const from = nearestOf(await this.spotsAt(start, MAX_GOAL_GAP_M, opts.season), this.tiles, opts.season);
      if (spots.length === 0 || !from) return null;
      const trace = await this.wayBetween(from, spots, goal, opts.season, {
        maxCost: MAX_MINUTES * 6,
        maxMinutes: MAX_MINUTES * 2,
        maxMeters: MAX_METERS * 2,
      });
      if (!trace) return null;
      const [x, y] = toUnits(start.lng, start.lat);
      const near = this.headNear(x, y);
      const place: TourStart = { ...start, name: near?.name ?? '', elevationM: Math.round(from.ele) };
      return this.plan(trace.trace, place, goal, trace.spot, from.distM > ON_TRAIL_M ? from.distM : 0, opts.season);
    });
  }

  /** The way along trails between two taps, or a straight line where no trail connects them. */
  connect(a: LngLat, b: LngLat, opts: { season: SeasonMode }): Promise<TrailConnection> {
    return this.use(async () => {
      const [ax, ay] = toUnits(a.lng, a.lat);
      const [bx, by] = toUnits(b.lng, b.lat);
      const straight = Math.hypot(ax - bx, ay - by) * metersPerUnit(ay);
      const from = nearestOf(await this.spotsAt(a, MAX_TAP_GAP_M, opts.season), this.tiles, opts.season);
      const to = nearestOf(await this.spotsAt(b, MAX_TAP_GAP_M, opts.season), this.tiles, opts.season);
      if (from && to && straight <= MAX_METERS) {
        const least = walkMinutes(straight, Math.max(0, to.ele - from.ele), Math.max(0, from.ele - to.ele), opts.season);
        const way = await this.wayBetween(from, [to], null, opts.season, {
          maxCost: least * 6 + 60,
          maxMinutes: MAX_MINUTES * 2,
          maxMeters: straight * 5 + 1000,
        });
        if (way) {
          const legs = [from, to].map((s) => (s.distM > ON_TRAIL_M ? s.distM : 0));
          const points = way.trace.points;
          if (legs[0]) points.unshift([ax, ay, (await this.heightAt(a)) ?? from.ele]);
          if (legs[1]) points.push([bx, by, (await this.heightAt(b)) ?? to.ele]);
          return { ...this.describe(way.trace, legs[0] + legs[1], opts.season), onTrail: true };
        }
      }
      const ends = await Promise.all([a, b].map((p) => this.heightAt(p)));
      const line: LinePoint[] = [
        [a.lng, a.lat, ends[0] ?? from?.ele ?? 0],
        [b.lng, b.lat, ends[1] ?? to?.ele ?? 0],
      ];
      const climb = line[1][2] - line[0][2];
      return {
        line,
        onTrail: false,
        distanceM: straight,
        ascentM: Math.max(0, climb),
        descentM: Math.max(0, -climb),
        sacGrade: 0,
        hasFerrata: false,
        hasGlacier: false,
        offTrailM: straight,
        skiShare: 0,
      };
    });
  }

  /** The named peak, hut, saddle or lake at a place. */
  goalNear(lng: number, lat: number, maxM = 300): Promise<TourGoal | null> {
    return this.use(async () => {
      const [x, y] = toUnits(lng, lat);
      const scale = metersPerUnit(y);
      let best: TourGoal | null = null;
      let bestM = maxM;
      for (const t of await this.loadAll(tilesAround(x, y, maxM))) {
        for (const g of this.tiles[t].goals) {
          const [gx, gy] = toUnits(g.lng, g.lat);
          const d = Math.hypot(gx - x, gy - y) * scale;
          if (d <= bestM) {
            best = g;
            bestM = d;
          }
        }
      }
      return best && { ...best };
    });
  }

  private async use<T>(work: () => Promise<T>): Promise<T> {
    if (this.busy === 0 && this.tiles.length > KEEP_TILES) {
      this.tiles = [];
      this.byKey.clear();
      this.borderIds.clear();
      this.borderPlaces.clear();
      this.nodeCount = 0;
    }
    this.busy++;
    try {
      return await work();
    } finally {
      this.busy--;
    }
  }

  private loadAll(list: Array<[number, number]>): Promise<number[]> {
    return Promise.all(list.map(([x, y]) => this.tile(x, y))).then((all) => all.filter((t) => t >= 0));
  }

  /** Loads a tile once and returns its place in `tiles`, or -1 for an empty one. */
  private tile(x: number, y: number): Promise<number> {
    const key = `${x}/${y}`;
    let job = this.byKey.get(key);
    if (!job) {
      job = this.loadTile(x, y).then(async (data) => (data ? this.add(await decodeTile(x, y, data)) : -1));
      this.byKey.set(key, job);
      job.catch(() => this.byKey.delete(key));
    }
    return job.catch((err: unknown) => {
      // A saved area ends somewhere. The routes inside it still count.
      if (isDeviceOnline() || this.tiles.length === 0) throw err;
      return -1;
    });
  }

  /** Numbers the nodes of a tile. Those on its border may be known from the tile next to it. */
  private add(tile: Tile): number {
    const at = this.tiles.length;
    const count = tile.ids.length;
    if (this.nodeCount + count > this.nodeTile.length) {
      const size = Math.max(this.nodeCount + count, this.nodeTile.length * 2);
      const tiles = new Int32Array(size);
      const locals = new Int32Array(size);
      tiles.set(this.nodeTile);
      locals.set(this.nodeLocal);
      this.nodeTile = tiles;
      this.nodeLocal = locals;
    }
    for (let n = 0; n < count; n++) {
      const border = isBorder(tile.x[n], tile.y[n]);
      const key = border ? tile.x[n] * WORLD_UNITS + tile.y[n] : 0;
      const known = border ? this.borderIds.get(key) : undefined;
      if (known !== undefined) {
        tile.ids[n] = known;
        this.borderPlaces.get(known)!.push([at, n]);
        continue;
      }
      const id = this.nodeCount++;
      tile.ids[n] = id;
      this.nodeTile[id] = at;
      this.nodeLocal[id] = n;
      if (border) {
        this.borderIds.set(key, id);
        this.borderPlaces.set(id, []);
      }
    }
    this.tiles.push(tile);
    return at;
  }

  /** The nearest places on the network: on a foot path, on a ski line, and on a via ferrata. */
  private async spotsAt(p: LngLat, maxM: number, season: SeasonMode): Promise<Spot[]> {
    const [x, y] = toUnits(p.lng, p.lat);
    const tiles = await this.loadAll(tilesAround(x, y, maxM));
    const best: Array<Spot | null> = [null, null, null];
    const scale = metersPerUnit(y);
    for (const t of tiles) {
      const tile = this.tiles[t];
      for (let e = 0; e < tile.a.length; e++) {
        const attr = tile.attr[e];
        const kind = kindOf(attr);
        const isFerrata = kind === KIND.ferrata;
        if (isFerrata && season === 'winter') continue;
        const group = isFerrata ? 2 : kind === KIND.skitour || kind === KIND.piste ? 1 : 0;
        let limit = (best[group]?.distM ?? maxM) / scale;
        let lx = tile.x[tile.a[e]] - x;
        let ly = tile.y[tile.a[e]] - y;
        for (let k = tile.first[e]; k <= tile.first[e + 1]; k++) {
          const end = k === tile.first[e + 1];
          const nx = (end ? tile.x[tile.b[e]] : tile.px[k]) - x;
          const ny = (end ? tile.y[tile.b[e]] : tile.py[k]) - y;
          const near =
            Math.min(lx, nx) <= limit && Math.max(lx, nx) >= -limit && Math.min(ly, ny) <= limit && Math.max(ly, ny) >= -limit;
          if (near) {
            const dx = nx - lx;
            const dy = ny - ly;
            const l2 = dx * dx + dy * dy;
            const f = l2 > 0 ? Math.min(1, Math.max(0, -(lx * dx + ly * dy) / l2)) : 0;
            const d = Math.hypot(lx + f * dx, ly + f * dy);
            if (d < limit) {
              limit = d;
              const at = k - tile.first[e];
              const [, , e0] = pointOf(tile, e, at);
              const [, , e1] = pointOf(tile, e, at + 1);
              best[group] = {
                tile: t,
                edge: e,
                at,
                t: f,
                x: x + lx + f * dx,
                y: y + ly + f * dy,
                ele: e0 + (e1 - e0) * f,
                distM: d * scale,
              };
            }
          }
          lx = nx;
          ly = ny;
        }
      }
    }
    return best.filter((s) => s !== null);
  }

  /** Begins at the spots, with the straight way from each to the goal. */
  private startSearch(spots: Spot[], goal: TourGoal | null, season: SeasonMode): Search {
    const search = new Search();
    search.ensure(this.nodeCount);
    const closest = nearestOf(spots)?.distM ?? 0;
    spots.forEach((s, i) => {
      const rise = goal ? goal.elevationM - s.ele : 0;
      const leg = walkMinutes(s.distM, Math.max(0, rise), Math.max(0, -rise), season);
      const tile = this.tiles[s.tile];
      const { cost, minutes } = costsOf(tile, season);
      const share = shareOf(tile, s);
      // Walking from node a to the spot uses the first part of the edge, from b the last part
      for (const back of [0, 1]) {
        const part = back ? 1 - share : share;
        const id = tile.ids[back ? tile.b[s.edge] : tile.a[s.edge]];
        const total = cost[back][s.edge] * part + leg * (s.distM > closest + ON_TRAIL_M / 2 ? 6 : 2);
        if (total >= search.cost[id]) continue;
        search.cost[id] = total;
        search.minutes[id] = minutes[back][s.edge] * part + leg;
        search.meters[id] = tile.len[s.edge] * part + s.distM;
        search.spot[id] = i;
        search.heap.push(total, id);
      }
    });
    return search;
  }

  private async run(search: Search, limits: Limits): Promise<void> {
    const { heuristic } = limits;
    let sliceStart = performance.now();
    let steps = 0;
    while (search.heap.size > 0) {
      const u = search.heap.pop();
      if (search.done[u]) continue;
      const cost = search.cost[u];
      if (cost > limits.maxCost) {
        if (heuristic) continue;
        break;
      }
      search.done[u] = 1;
      if (limits.visit?.(u, cost)) break;
      if ((++steps & 255) === 0 && performance.now() - sliceStart > PAUSE_AFTER_MS) {
        await pause();
        sliceStart = performance.now();
      }
      const t0 = this.nodeTile[u];
      const n0 = this.nodeLocal[u];
      const x = this.tiles[t0].x[n0];
      const y = this.tiles[t0].y[n0];
      const border = isBorder(x, y);
      if (border) {
        await this.loadAll(tilesAround(x, y, 1));
        search.ensure(this.nodeCount);
      }
      this.expand(search, limits, u, t0, n0);
      if (border) for (const [t, n] of this.borderPlaces.get(u) ?? []) this.expand(search, limits, u, t, n);
    }
  }

  private expand(search: Search, limits: Limits, u: number, t: number, n: number): void {
    const tile = this.tiles[t];
    const { cost, minutes } = costsOf(tile, limits.season);
    for (let k = tile.from[n]; k < tile.from[n + 1]; k++) {
      const e = tile.list[k];
      // The walker comes from the other end of the edge
      const atB = tile.b[e] === n;
      const other = atB ? tile.a[e] : tile.b[e];
      const v = tile.ids[other];
      if (search.done[v]) continue;
      const way = atB ? 0 : 1;
      const total = search.cost[u] + cost[way][e];
      if (!(total < search.cost[v])) continue;
      const time = search.minutes[u] + minutes[way][e];
      const meters = search.meters[u] + tile.len[e];
      if (time > limits.maxMinutes || meters > limits.maxMeters) continue;
      search.cost[v] = total;
      search.minutes[v] = time;
      search.meters[v] = meters;
      search.viaEdge[v] = e;
      search.viaTile[v] = t;
      search.next[v] = u;
      search.spot[v] = search.spot[u];
      const left = limits.heuristic?.(tile.x[other], tile.y[other], tile.ele[other]) ?? 0;
      search.heap.push(total + left, v);
    }
  }

  /** The best way from a place on the network to one of the spots, which belong to the goal. */
  private async wayBetween(
    from: Spot,
    spots: Spot[],
    goal: TourGoal | null,
    season: SeasonMode,
    limits: { maxCost: number; maxMinutes: number; maxMeters: number }
  ): Promise<{ trace: Trace; spot: Spot } | null> {
    const tile = this.tiles[from.tile];
    const { cost } = costsOf(tile, season);
    const share = shareOf(tile, from);
    const search = this.startSearch(spots, goal, season);
    const nodeA = tile.ids[tile.a[from.edge]];
    const nodeB = tile.ids[tile.b[from.edge]];
    let best = Infinity;
    let bestNode = -1;
    // Both on the same edge: straight along it
    const same = spots.find((s) => s.tile === from.tile && s.edge === from.edge);
    if (same) {
      const d = shareOf(tile, same) - share;
      best = d >= 0 ? cost[0][from.edge] * d : cost[1][from.edge] * -d;
    }
    const scale = metersPerUnit(from.y);
    await this.run(search, {
      season,
      ...limits,
      heuristic: (x, y, ele) => {
        const m = Math.hypot(x - from.x, y - from.y) * scale;
        return Math.max((m / 1000 / FLAT_KMH) * 60, (Math.max(0, ele - from.ele) / PACE[season].up) * 60) * 0.98;
      },
      visit: (node, c) => {
        // From the start the first part of the edge leads to a, the last part to b
        for (const [end, part, dir] of [[nodeA, share, 1], [nodeB, 1 - share, 0]]) {
          if (node !== end) continue;
          const total = c + cost[dir][from.edge] * part;
          if (total < best) {
            best = total;
            bestNode = node;
          }
        }
        return c >= best || (search.done[nodeA] === 1 && search.done[nodeB] === 1);
      },
    });
    if (best === Infinity) return null;
    if (bestNode < 0 && same) {
      return { trace: this.partTrace(from.tile, from.edge, from, same), spot: same };
    }
    const head = this.partTrace(from.tile, from.edge, from, bestNode === nodeA ? 'a' : 'b');
    return { trace: joinTraces(head, this.traceFrom(search, bestNode, spots)), spot: spots[search.spot[bestNode]] };
  }

  /** Follows the search from a node to the goal's spot. */
  private traceFrom(search: Search, node: number, spots: Spot[]): Trace {
    let out: Trace = { pieces: [], points: [], meters: 0 };
    const spot = spots[search.spot[node]];
    let at = node;
    while (search.next[at] >= 0) {
      const t = search.viaTile[at];
      const e = search.viaEdge[at];
      const tile = this.tiles[t];
      const forward = tile.ids[tile.a[e]] === at;
      const count = tile.first[e + 1] - tile.first[e] + 2;
      for (let k = out.points.length === 0 ? 0 : 1; k < count; k++) {
        out.points.push(pointOf(tile, e, forward ? k : count - 1 - k));
      }
      out.pieces.push({ tile: t, edge: e, meters: tile.len[e] });
      out.meters += tile.len[e];
      at = search.next[at];
    }
    if (spot) {
      const tile = this.tiles[spot.tile];
      const fromA = tile.ids[tile.a[spot.edge]] === at;
      out = joinTraces(out, this.partTrace(spot.tile, spot.edge, fromA ? 'a' : 'b', spot));
    }
    return out;
  }

  /** A part of one edge. */
  private partTrace(t: number, e: number, from: Spot | 'a' | 'b', to: Spot | 'a' | 'b'): Trace {
    const tile = this.tiles[t];
    const last = tile.first[e + 1] - tile.first[e] + 1;
    const place = (s: Spot | 'a' | 'b'): number => (s === 'a' ? 0 : s === 'b' ? last : s.at + s.t);
    const point = (s: Spot | 'a' | 'b'): [number, number, number] =>
      typeof s === 'string' ? pointOf(tile, e, place(s)) : [s.x, s.y, s.ele];
    const p = place(from);
    const q = place(to);
    const points = [point(from)];
    if (p < q) for (let k = Math.floor(p) + 1; k < q; k++) points.push(pointOf(tile, e, k));
    else for (let k = Math.ceil(p) - 1; k > q; k--) points.push(pointOf(tile, e, k));
    points.push(point(to));
    const share = (s: Spot | 'a' | 'b'): number => (s === 'a' ? 0 : s === 'b' ? 1 : shareOf(tile, s));
    const meters = Math.abs(share(from) - share(to)) * tile.len[e];
    return { pieces: meters > 0 ? [{ tile: t, edge: e, meters }] : [], points, meters };
  }

  /** Takes the best starts whose routes differ from each other. */
  private choose(
    found: Array<{ node: number; head: Trailhead }>,
    search: Search,
    spots: Spot[],
    goal: TourGoal,
    season: SeasonMode,
    max: number
  ): RoutePlan[] {
    const chosen: Array<{ plan: RoutePlan; edges: Set<string>; node: number; head: Trailhead }> = [];
    const alongRoad: typeof found = [];
    const tried = new Set<number>();
    const take = (f: (typeof found)[number], roadsToo: boolean): void => {
      const trace = this.traceFrom(search, f.node, spots);
      if (!roadsToo && this.beginsOnRoad(trace)) {
        alongRoad.push(f);
        return;
      }
      const keys = trace.pieces.map((p) => `${p.tile}/${p.edge}`);
      for (const c of chosen) {
        let shared = 0;
        trace.pieces.forEach((p, i) => {
          if (c.edges.has(keys[i])) shared += p.meters;
        });
        if (shared > trace.meters * MAX_SHARED) return;
        const scale = metersPerUnit(c.head.y);
        if (trace.points.some((p) => Math.hypot(p[0] - c.head.x, p[1] - c.head.y) * scale < 150)) return;
      }
      const spot = spots[search.spot[f.node]];
      const [lng, lat] = toLngLat(f.head.x, f.head.y);
      const start: TourStart = { name: f.head.name, lng, lat, elevationM: Math.round(trace.points[0][2]) };
      chosen.push({ plan: this.plan(trace, start, goal, spot, 0, season), edges: new Set(keys), node: f.node, head: f.head });
    };
    for (const list of [found, alongRoad]) {
      const roadsToo = list === alongRoad;
      if (roadsToo && chosen.length > 0) break;
      for (const f of [...list]) {
        if (chosen.length >= max) break;
        if (tried.has(f.node) && !roadsToo) continue;
        tried.add(f.node);
        take(f, roadsToo);
      }
    }
    return chosen.map((c) => c.plan);
  }

  /** Whether one could just drive on: the first long part is a public road. */
  private beginsOnRoad(trace: Trace): boolean {
    const look = Math.min(1500, trace.meters / 2);
    let walked = 0;
    let road = 0;
    for (const p of trace.pieces) {
      const m = Math.min(p.meters, look - walked);
      if (isRoad(this.tiles[p.tile].attr[p.edge])) road += m;
      walked += m;
      if (walked >= look) break;
    }
    return road > 700 && road > walked * 0.6;
  }

  private plan(trace: Trace, start: TourStart, goal: TourGoal, spot: Spot, startGapM: number, season: SeasonMode): RoutePlan {
    const [sx, sy] = toUnits(start.lng, start.lat);
    const [gx, gy] = toUnits(goal.lng, goal.lat);
    trace.points.unshift([sx, sy, trace.points[0][2]]);
    const legM = spot.distM > REACHED_M ? spot.distM : 0;
    if (legM) trace.points.push([gx, gy, goal.elevationM || spot.ele]);
    const total = this.describe(trace, startGapM + legM, season);
    return { ...total, start, goal, isOutAndBack: true };
  }

  private describe(trace: Trace, offTrailM: number, season: SeasonMode): Omit<TrailConnection, 'onTrail'> {
    let sacGrade = 0;
    let hasFerrata = false;
    let hasGlacier = false;
    let ski = 0;
    for (const p of trace.pieces) {
      const attr = this.tiles[p.tile].attr[p.edge];
      const kind = kindOf(attr);
      // On a ski tour line the grade is that of the summer path
      if (season === 'summer' || skiOf(attr) !== 1) sacGrade = Math.max(sacGrade, sacOf(attr));
      hasFerrata ||= kind === KIND.ferrata;
      hasGlacier ||= (attr & ON_GLACIER) !== 0;
      if (skiOf(attr) !== 0 || kind === KIND.track || isRoad(attr)) ski += p.meters;
    }
    const line: LinePoint[] = [];
    let lastX = NaN;
    let lastY = NaN;
    for (const [x, y, ele] of trace.points) {
      if (x === lastX && y === lastY) continue;
      const [lng, lat] = toLngLat(x, y);
      const prev = line.at(-1);
      if (prev) {
        // Long straight parts get points in between, for the height profile
        const steps = Math.ceil((Math.hypot(x - lastX, y - lastY) * metersPerUnit(y)) / MAX_STEP_M);
        for (let k = 1; k < steps; k++) {
          const f = k / steps;
          line.push([prev[0] + (lng - prev[0]) * f, prev[1] + (lat - prev[1]) * f, prev[2] + (ele - prev[2]) * f]);
        }
      }
      line.push([lng, lat, Math.round(ele * 10) / 10]);
      lastX = x;
      lastY = y;
    }
    if (line.length === 1) line.push([...line[0]]);
    const { ascentM, descentM } = climbOf(line);
    const distanceM = trace.meters + offTrailM;
    return {
      line,
      distanceM,
      ascentM,
      descentM,
      sacGrade,
      hasFerrata,
      hasGlacier,
      offTrailM,
      skiShare: distanceM > 0 ? ski / distanceM : 0,
    };
  }

  private headNear(x: number, y: number): Trailhead | null {
    const tile = this.tileAt(x, y);
    const scale = metersPerUnit(y);
    let best: Trailhead | null = null;
    let bestM = 250;
    for (const h of tile?.heads ?? []) {
      const d = Math.hypot(h.x - x, h.y - y) * scale;
      if (d < bestM && h.name) {
        best = h;
        bestM = d;
      }
    }
    return best;
  }

  private tileAt(x: number, y: number): Tile | undefined {
    return this.tiles.find(
      (t) => t.x.length > 0 && Math.floor(t.x[0] / TILE_UNITS) === Math.floor(x / TILE_UNITS) && Math.floor(t.y[0] / TILE_UNITS) === Math.floor(y / TILE_UNITS)
    );
  }

  private async heightAt(p: LngLat): Promise<number | null> {
    const own = await this.elevationAt?.(p.lng, p.lat).catch(() => null);
    if (own != null) return own;
    return nearestOf(await this.spotsAt(p, 2000, 'summer'))?.ele ?? null;
  }
}

const isBorder = (x: number, y: number): boolean => x % TILE_UNITS === 0 || y % TILE_UNITS === 0;

/** Point k of an edge, where 0 is node a. */
function pointOf(tile: Tile, e: number, k: number): [number, number, number] {
  if (k === 0) return [tile.x[tile.a[e]], tile.y[tile.a[e]], tile.ele[tile.a[e]]];
  const i = tile.first[e] + k - 1;
  if (i >= tile.first[e + 1]) return [tile.x[tile.b[e]], tile.y[tile.b[e]], tile.ele[tile.b[e]]];
  return [tile.px[i], tile.py[i], tile.pe[i]];
}

/** Share of the edge's length between node a and the spot. */
function shareOf(tile: Tile, s: Spot): number {
  const last = tile.first[s.edge + 1] - tile.first[s.edge] + 1;
  let before = 0;
  let total = 0;
  for (let k = 0; k < last; k++) {
    const [ax, ay] = pointOf(tile, s.edge, k);
    const [bx, by] = pointOf(tile, s.edge, k + 1);
    const l = Math.hypot(bx - ax, by - ay);
    if (k < s.at) before += l;
    else if (k === s.at) before += l * s.t;
    total += l;
  }
  return total > 0 ? before / total : 0;
}

function joinTraces(a: Trace, b: Trace): Trace {
  return { pieces: [...a.pieces, ...b.pieces], points: [...a.points, ...b.points], meters: a.meters + b.meters };
}

/** The nearest spot. With a tile lookup, a usual way for the season wins over one a little closer. */
function nearestOf(spots: Spot[], tiles?: Tile[], season?: SeasonMode): Spot | null {
  const rate = (s: Spot): number => {
    if (!tiles) return s.distM;
    const attr = tiles[s.tile].attr[s.edge];
    const odd = season === 'winter' ? skiOf(attr) === 0 : kindOf(attr) === KIND.ferrata || kindOf(attr) === KIND.skitour;
    return s.distM + (odd ? ODD_WAY_M : 0);
  };
  return spots.reduce<Spot | null>((best, s) => (best && rate(best) <= rate(s) ? best : s), null);
}

/** Climb and descent of a line, without bumps below the threshold. */
export function climbOf(line: LinePoint[]): { ascentM: number; descentM: number } {
  let ascentM = 0;
  let descentM = 0;
  if (line.length === 0) return { ascentM, descentM };
  let low = line[0][2];
  let high = low;
  let rising: boolean | null = null;
  for (const [, , ele] of line) {
    if (rising !== false && ele > high) high = ele;
    if (rising !== true && ele < low) low = ele;
    if (rising === null) {
      if (high - low >= CLIMB_THRESHOLD_M) rising = ele === high;
    } else if (rising && high - ele >= CLIMB_THRESHOLD_M) {
      ascentM += high - low;
      rising = false;
      low = ele;
    } else if (!rising && ele - low >= CLIMB_THRESHOLD_M) {
      descentM += high - low;
      rising = true;
      high = ele;
    }
  }
  if (rising === true) ascentM += high - low;
  if (rising === false) descentM += high - low;
  return { ascentM: Math.round(ascentM), descentM: Math.round(descentM) };
}
