import type { HomeLocation } from '../types';

/**
 * Drive times from the home to any place in and around the Alps.
 * The road graph comes from `scripts/build-drive-graph`, the search runs on the device.
 */

/** Area with road data: [west, south, east, north]. */
export const DRIVE_BBOX: [number, number, number, number] = [4.5, 43.5, 17.5, 50.2];

/** From farther away than this no road can be reached. */
const MAX_ACCESS_M = 2000;
const MAX_HOME_ACCESS_M = 5000;
/** Seconds per metre to the closest road: 25 km/h and a detour of 30 %. */
const ACCESS_S_PER_M = (1.3 * 3.6) / 25;
const CELL_DEG = 0.02;
/** The page gets a turn after this many ms of work. */
const SLICE_MS = 12;
const NO_WAY = 0xffff;
const UNREACHED = 0x7fffffff;
const MAX_CACHED = 6;

export interface DriveSeason {
  name: string;
  /** First and last closed day as MM-DD. */
  from: string;
  until: string;
}

interface RoadGraph {
  lng: Float32Array;
  lat: Float32Array;
  /** Edges that leave node n are first[n] .. first[n + 1]. */
  first: Int32Array;
  target: Int32Array;
  /** In seconds. */
  cost: Uint16Array;
  /** Index in seasons + 1, or 0 for roads that stay open. */
  season: Uint8Array;
  seasons: DriveSeason[];
  /** Nodes per grid cell, without those on motorways and in tunnels. */
  cellFirst: Int32Array;
  cellNodes: Int32Array;
}

const COLS = Math.ceil((DRIVE_BBOX[2] - DRIVE_BBOX[0]) / CELL_DEG);
const ROWS = Math.ceil((DRIVE_BBOX[3] - DRIVE_BBOX[1]) / CELL_DEG);

export function driveFileUrl(): string {
  return `${import.meta.env.BASE_URL}drive/roads.bin`;
}

/** 100 becomes "1 h 40", 35 becomes "35 min". Rounded to 5 minutes. */
export function formatDrive(minutes: number): string {
  const rounded = Math.max(5, Math.round(minutes / 5) * 5);
  const hours = Math.floor(rounded / 60);
  const rest = rounded % 60;
  if (hours === 0) return `${rest} min`;
  return rest === 0 ? `${hours} h` : `${hours} h ${String(rest).padStart(2, '0')}`;
}

export function inDriveArea(lng: number, lat: number): boolean {
  return lng >= DRIVE_BBOX[0] && lng <= DRIVE_BBOX[2] && lat >= DRIVE_BBOX[1] && lat <= DRIVE_BBOX[3];
}

export function isClosedOn(season: DriveSeason, date: string): boolean {
  const day = date.slice(5, 10);
  return season.from <= season.until
    ? day >= season.from && day <= season.until
    : day >= season.from || day <= season.until;
}

async function gunzip(data: ArrayBuffer): Promise<ArrayBuffer> {
  const head = new Uint8Array(data, 0, Math.min(2, data.byteLength));
  if (head[0] !== 0x1f || head[1] !== 0x8b) return data;
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

async function fetchRoads(): Promise<ArrayBuffer> {
  const url = driveFileUrl();
  const res = await fetch(url).catch(async (err: unknown) => {
    const saved = typeof caches === 'undefined' ? undefined : await caches.match(url);
    if (!saved) throw err;
    return saved;
  });
  if (!res.ok) throw new Error(`Road data: HTTP ${res.status}`);
  return res.arrayBuffer();
}

/** Lets the page draw and react during long work. */
class Breather {
  private since = performance.now();

  due(): boolean {
    return performance.now() - this.since > SLICE_MS;
  }

  async pause(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
    this.since = performance.now();
  }
}

/** The format is described in scripts/build-drive-graph/encode.go. */
async function parseRoads(file: ArrayBuffer): Promise<RoadGraph> {
  const bytes = new Uint8Array(await gunzip(file));
  // Some servers answer a missing file with their HTML start page
  if (String.fromCharCode(...bytes.subarray(0, 4)) !== 'DRV1') throw new Error('This is not road data');
  const headLength = new DataView(bytes.buffer).getUint32(4, true);
  const head = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headLength))) as {
    nodes: number;
    links: number;
    closed: number;
    seasons: DriveSeason[];
  };
  let at = 8 + headLength;
  const next = (): number => {
    let value = 0;
    let scale = 1;
    for (;;) {
      const b = bytes[at++];
      value += (b & 127) * scale;
      if (b < 128) return value;
      scale *= 128;
    }
  };
  const nextSigned = (): number => {
    const v = next();
    return v % 2 ? -(v + 1) / 2 : v / 2;
  };
  const breather = new Breather();
  const each = async (from: number, to: number, step: (i: number) => void): Promise<void> => {
    for (let i = from; i < to; i++) {
      step(i);
      if ((i & 4095) === 0 && breather.due()) await breather.pause();
    }
  };

  const n = head.nodes;
  // Edge i ties node i to an earlier one, further links follow after the nodes. Edge 0 is unused.
  const edgeCount = n + head.links;
  const a = new Int32Array(edgeCount);
  const b = new Int32Array(edgeCount);
  const there = new Uint16Array(edgeCount);
  const back = new Uint16Array(edgeCount);
  const season = new Uint8Array(edgeCount);
  const noAccess = new Uint8Array(n);
  const lng = new Float32Array(n);
  const lat = new Float32Array(n);

  await each(0, n, (i) => {
    const v = next();
    noAccess[i] = v & 1;
    a[i] = i - (v >> 1);
    b[i] = i;
  });
  for (const list of [lng, lat]) {
    // Whole numbers of 0.0001 degrees until the end, so that no errors add up
    await each(0, n, (i) => {
      list[i] = nextSigned() + (i > 0 ? list[a[i]] : 0);
    });
    await each(0, n, (i) => {
      list[i] /= 1e4;
    });
  }
  const times = (i: number): void => {
    const first = next();
    const second = next();
    if (first === 0) {
      there[i] = NO_WAY;
      back[i] = Math.min(second, NO_WAY - 1);
      return;
    }
    there[i] = Math.min(first, NO_WAY - 1);
    if (second === 0) back[i] = there[i];
    else if (second === 1) back[i] = NO_WAY;
    else {
      const z = second - 1;
      back[i] = Math.min(first + (z % 2 ? -(z + 1) / 2 : z / 2), NO_WAY - 1);
    }
  };
  await each(1, n, times);
  let last = 0;
  await each(n, edgeCount, (i) => {
    last += next();
    a[i] = last;
    b[i] = last - next();
  });
  await each(n, edgeCount, times);
  let edge = 0;
  for (let i = 0; i < head.closed; i++) {
    edge += next();
    season[edge] = next() + 1;
  }

  // Edge lists per node, only with directions that may be driven
  const first = new Int32Array(n + 1);
  await each(1, edgeCount, (i) => {
    if (there[i] !== NO_WAY) first[a[i] + 1]++;
    if (back[i] !== NO_WAY) first[b[i] + 1]++;
  });
  for (let i = 0; i < n; i++) first[i + 1] += first[i];
  const fill = first.slice(0, n);
  const target = new Int32Array(first[n]);
  const cost = new Uint16Array(first[n]);
  const seasonOf = new Uint8Array(first[n]);
  await each(1, edgeCount, (i) => {
    if (there[i] !== NO_WAY) {
      const k = fill[a[i]]++;
      target[k] = b[i];
      cost[k] = there[i];
      seasonOf[k] = season[i];
    }
    if (back[i] !== NO_WAY) {
      const k = fill[b[i]]++;
      target[k] = a[i];
      cost[k] = back[i];
      seasonOf[k] = season[i];
    }
  });

  const cellFirst = new Int32Array(COLS * ROWS + 1);
  const cellOf = new Int32Array(n);
  await each(0, n, (i) => {
    cellOf[i] = row(lat[i]) * COLS + column(lng[i]);
    if (!noAccess[i]) cellFirst[cellOf[i] + 1]++;
  });
  for (let i = 0; i < COLS * ROWS; i++) cellFirst[i + 1] += cellFirst[i];
  const cellFill = cellFirst.slice(0, COLS * ROWS);
  const cellNodes = new Int32Array(cellFirst[COLS * ROWS]);
  await each(0, n, (i) => {
    if (!noAccess[i]) cellNodes[cellFill[cellOf[i]]++] = i;
  });
  return { lng, lat, first, target, cost, season: seasonOf, seasons: head.seasons, cellFirst, cellNodes };
}

function column(lng: number): number {
  return Math.min(COLS - 1, Math.max(0, Math.floor((lng - DRIVE_BBOX[0]) / CELL_DEG)));
}

function row(lat: number): number {
  return Math.min(ROWS - 1, Math.max(0, Math.floor((lat - DRIVE_BBOX[1]) / CELL_DEG)));
}

/**
 * The closest places to get on the road, with the distance in m. Others that are hardly farther
 * away count too, because the closest one can be on the wrong side of a one-way road.
 */
function access(g: RoadGraph, lng: number, lat: number, maxM: number): Array<{ node: number; m: number }> {
  if (!inDriveArea(lng, lat)) return [];
  const kx = 111320 * Math.cos((lat * Math.PI) / 180);
  const ky = 111200;
  const x1 = column(lng - maxM / kx);
  const x2 = column(lng + maxM / kx);
  const found: Array<{ node: number; m: number }> = [];
  let nearest = maxM;
  for (let y = row(lat - maxM / ky); y <= row(lat + maxM / ky); y++) {
    for (let k = g.cellFirst[y * COLS + x1]; k < g.cellFirst[y * COLS + x2 + 1]; k++) {
      const node = g.cellNodes[k];
      const m = Math.hypot((g.lng[node] - lng) * kx, (g.lat[node] - lat) * ky);
      if (m > nearest * 1.5 + 100 || m > maxM) continue;
      nearest = Math.min(nearest, m);
      found.push({ node, m });
    }
  }
  return found.filter((f) => f.m <= nearest * 1.5 + 100);
}

/** Seconds from the home to every node (Dijkstra with a binary heap). */
async function search(g: RoadGraph, home: HomeLocation, isClosed: Uint8Array): Promise<Int32Array> {
  const seconds = new Int32Array(g.lng.length).fill(UNREACHED);
  const heapTime = new Int32Array(g.target.length + 64);
  const heapNode = new Int32Array(g.target.length + 64);
  let size = 0;
  const push = (time: number, node: number): void => {
    let i = size++;
    while (i > 0) {
      const up = (i - 1) >> 1;
      if (heapTime[up] <= time) break;
      heapTime[i] = heapTime[up];
      heapNode[i] = heapNode[up];
      i = up;
    }
    heapTime[i] = time;
    heapNode[i] = node;
  };
  const starts = access(g, home.lng, home.lat, MAX_HOME_ACCESS_M);
  starts.sort((p, q) => p.m - q.m);
  for (const { node, m } of starts.slice(0, 32)) {
    seconds[node] = Math.round(m * ACCESS_S_PER_M);
    push(seconds[node], node);
  }
  const breather = new Breather();
  let steps = 0;
  while (size > 0) {
    const time = heapTime[0];
    const node = heapNode[0];
    size--;
    const lastTime = heapTime[size];
    const lastNode = heapNode[size];
    let i = 0;
    for (;;) {
      let child = 2 * i + 1;
      if (child >= size) break;
      if (child + 1 < size && heapTime[child + 1] < heapTime[child]) child++;
      if (heapTime[child] >= lastTime) break;
      heapTime[i] = heapTime[child];
      heapNode[i] = heapNode[child];
      i = child;
    }
    heapTime[i] = lastTime;
    heapNode[i] = lastNode;
    if (time > seconds[node]) continue;
    for (let k = g.first[node]; k < g.first[node + 1]; k++) {
      const t = time + g.cost[k];
      if (t >= seconds[g.target[k]] || isClosed[g.season[k]]) continue;
      seconds[g.target[k]] = t;
      push(t, g.target[k]);
    }
    if ((++steps & 2047) === 0 && breather.due()) await breather.pause();
  }
  return seconds;
}

export class DriveTimes {
  private home: HomeLocation | null = null;
  private graph: RoadGraph | null = null;
  private loading: Promise<RoadGraph> | null = null;
  private seconds: Int32Array | null = null;
  private readonly cache = new Map<string, Promise<Int32Array>>();
  private request = 0;
  private latest: Promise<void> | null = null;

  constructor(private readonly load: () => Promise<ArrayBuffer> = fetchRoads) {}

  /** True when `minutes` can answer for the current home. */
  get ready(): boolean {
    return this.seconds !== null;
  }

  /** Drive times from another place with the same road data. */
  from(home: HomeLocation): DriveTimes {
    const other = new DriveTimes(this.load);
    other.loading = this.loading;
    other.setHome(home);
    return other;
  }

  /** Call `prepare` afterwards. */
  setHome(home: HomeLocation): void {
    if (this.home?.lng === home.lng && this.home.lat === home.lat) return;
    this.home = { ...home };
    this.seconds = null;
    this.request++;
  }

  /**
   * Finds the drive times for a day (YYYY-MM-DD), which decides on passes with a winter closure.
   * Rejects when the road data cannot be loaded. The next call then tries again.
   * An earlier call that is still open waits for the latest one.
   */
  async prepare(date: string): Promise<void> {
    let run = (this.latest = this.find(date));
    for (;;) {
      const isLatest = () => run === this.latest;
      await run.catch((err: unknown) => {
        if (isLatest()) throw err;
      });
      if (isLatest()) return;
      run = this.latest;
    }
  }

  private async find(date: string): Promise<void> {
    const home = this.home;
    if (!home) return;
    const request = ++this.request;
    this.loading ??= this.load().then(parseRoads);
    const graph = await this.loading.catch((err: unknown) => {
      this.loading = null;
      throw err;
    });
    this.graph = graph;
    if (request !== this.request) return;

    const isClosed = Uint8Array.from([false, ...graph.seasons.map((s) => isClosedOn(s, date))], Number);
    const key = `${home.lng},${home.lat},${isClosed.join('')}`;
    let result = this.cache.get(key);
    if (!result) {
      result = search(graph, home, isClosed);
      this.cache.set(key, result);
      if (this.cache.size > MAX_CACHED) this.cache.delete(this.cache.keys().next().value!);
    }
    const seconds = await result;
    if (request === this.request) this.seconds = seconds;
  }

  /** Minutes to drive to a place, or null without a road within 2 km or an open way there. */
  minutes(lng: number, lat: number): number | null {
    if (!this.graph || !this.seconds) return null;
    let best = Infinity;
    for (const { node, m } of access(this.graph, lng, lat, MAX_ACCESS_M)) {
      const s = this.seconds[node];
      if (s !== UNREACHED) best = Math.min(best, s + m * ACCESS_S_PER_M);
    }
    return best === Infinity ? null : best / 60;
  }

  /** Whether a home there would work. Before the road data is loaded, only its area counts. */
  covers(lng: number, lat: number): boolean {
    if (!this.graph) return inDriveArea(lng, lat);
    return access(this.graph, lng, lat, MAX_HOME_ACCESS_M).length > 0;
  }
}
