import { ALPS_WEATHER_BBOX } from '../config/alps';
import { isDeviceOnline } from '../platform/ios';
import type { PrecipWorkerRequest, PrecipWorkerResponse } from '../workers/precip-worker';
import { LATTICE_COLS, LATTICE_ROWS } from './lattice';
import { isSourceInView, mmOfCode, pictureIndex, pictureSize, trustAt, type PrecipPicture, type PrecipSourceId } from './measured-precip-sources';
import { getKvRecord, putKvRecord } from './offline-store';
import type { ObservedDay } from './satellite-clouds';
import { sliderTimeToUtc } from './sun';

/**
 * Rain and snow that was really measured, for the hours that have passed, see
 * `measured-precip-sources.ts`. After the newest measurement it turns into the forecast.
 */

const HOUR_MS = 3_600_000;
/**
 * In a comparison with rain gauges on seven days, the last measured hour and the forecast together
 * were better than either alone for one to two hours, and no better from the third hour on.
 */
export const PRECIP_FADE_MS = 3 * HOUR_MS;
/** A sum is published this long after its hour at the earliest. */
const PUBLISHED_AFTER_MS = 5 * 60_000;
const CHECK_NEWEST_MS = 5 * 60_000;
const RETRY_MS = 60_000;
const PARALLEL = 4;
const MAX_FAILURES = 3;
/** A day and the hours around it. Up to 290 KB each. */
const MAX_KEPT = 30;
/** So many hours around the shown one are put on the map before the rest of the day is there. */
const FIRST_HOURS = 3;
const KV_PREFIX = 'weather:measured-precip:v1:';
const DAY_STEPS = 25;

const SWISS_ITEMS = 'https://data.geo.admin.ch/api/stac/v1/collections/ch.meteoschweiz.ogd-radar-precip/items';
const GEOSPHERE = 'https://dataset.api.hub.geosphere.at/v1/grid/historical/inca-v2-1h-1km';
/** The part of GeoSphere's grid that is used. */
const GEOSPHERE_BBOX = '45.7,8.5,48.7,17.7';

export type LoadJson = (url: string) => Promise<unknown>;
export type LoadPictures = (source: PrecipSourceId, url: string) => Promise<Array<[number, PrecipPicture]>>;

interface Stored {
  newest: number;
  pictures: Array<[number, PrecipPicture]>;
}

interface Request {
  url: string;
  times: number[];
}

const loadJsonOnline: LoadJson = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
};

let worker: Worker | null = null;
let lastId = 0;
const waiting = new Map<number, (answer: PrecipWorkerResponse) => void>();

const loadPicturesOnline: LoadPictures = async (source, url) => {
  if (!worker) {
    worker = new Worker(new URL('../workers/precip-worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }: MessageEvent<PrecipWorkerResponse>) => {
      waiting.get(data.id)?.(data);
      waiting.delete(data.id);
    };
    worker.onerror = () => {
      for (const [id, answer] of waiting) answer({ id, error: 'The worker failed' });
      waiting.clear();
      worker = null;
    };
  }
  const id = ++lastId;
  const answer = await new Promise<PrecipWorkerResponse>((resolve) => {
    waiting.set(id, resolve);
    worker!.postMessage({ id, source, url } satisfies PrecipWorkerRequest);
  });
  if (!answer.pictures) throw new Error(answer.error);
  return answer.pictures;
};

const dayOfUtc = (utcMs: number) => new Date(utcMs).toISOString().slice(0, 10);
const minuteOfUtc = (utcMs: number) => new Date(utcMs).toISOString().slice(0, 16);

/** One weather service: which hours it has and the pictures loaded from it. */
abstract class Feed {
  readonly pictures = new Map<number, PrecipPicture>();
  newest: number | null = null;
  private nextCheck = 0;
  private pausedUntil = 0;
  private restored: Promise<void> | null = null;

  constructor(
    readonly id: PrecipSourceId,
    protected readonly loadJson: LoadJson,
    private readonly loadPictures: LoadPictures
  ) {}

  protected abstract findNewest(): Promise<number>;
  /** The files that hold some hours, in the order of the hours. */
  protected abstract requestsFor(times: number[]): Promise<Request[]>;

  /** The picture that counts at a moment and its weight against the forecast. */
  at(utcMs: number): { picture: PrecipPicture; weight: number } | null {
    if (this.newest === null) return null;
    const weight = 1 - Math.max(0, utcMs - this.newest) / PRECIP_FADE_MS;
    const picture = weight > 0 ? this.pictures.get(Math.min(utcMs, this.newest)) : undefined;
    return picture ? { picture, weight } : null;
  }

  /** Loads the hours that are missing, the first ones of the list first. */
  async load(times: number[], onPictures: () => void): Promise<void> {
    this.restored ??= this.restore(onPictures);
    await this.restored;
    if (!isDeviceOnline() || Date.now() < this.pausedUntil) return;
    try {
      let changed = false;
      if (Date.now() >= this.nextCheck) {
        const newest = await this.findNewest();
        if (newest !== this.newest) {
          // The older hours stay until the new one is there
          if (!this.pictures.has(newest)) await this.fetch([newest]);
          if (!this.pictures.has(newest)) throw new Error('The newest measurement is missing');
          this.newest = newest;
          changed = true;
          onPictures();
        }
        this.nextCheck = Math.max(Date.now() + CHECK_NEWEST_MS, newest + HOUR_MS + PUBLISHED_AFTER_MS);
      }
      const todo = times.filter((t) => t <= this.newest! && !this.pictures.has(t)).slice(0, MAX_KEPT - 1);
      for (const part of [todo.slice(0, FIRST_HOURS), todo.slice(FIRST_HOURS)]) {
        if (part.length === 0) continue;
        await this.fetch(part);
        changed = true;
        onPictures();
      }
      if (changed) await this.save();
    } catch (err) {
      console.warn(`[measured precipitation] ${this.id}:`, err);
      this.pausedUntil = Date.now() + RETRY_MS;
    }
  }

  private async fetch(times: number[]): Promise<void> {
    const requests = await this.requestsFor(times);
    let next = 0;
    let failures = 0;
    let failure: unknown;
    let loaded = 0;
    const work = async () => {
      while (next < requests.length && failures < MAX_FAILURES) {
        const request = requests[next++];
        try {
          for (const [time, picture] of await this.loadPictures(this.id, request.url)) {
            if (!request.times.includes(time)) continue;
            this.pictures.set(time, picture);
            loaded++;
          }
        } catch (err) {
          failures++;
          failure = err;
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, work));
    if (loaded === 0 && failures > 0) throw failure;
    // An hour that the service lacks must not keep the others away
    if (loaded < times.length) this.pausedUntil = Date.now() + RETRY_MS;
  }

  /** Keeps the hours for the next start and for use without a connection, except the oldest ones. */
  private async save(): Promise<void> {
    const times = [...this.pictures.keys()].sort((a, b) => a - b);
    for (const time of times.slice(0, Math.max(0, times.length - MAX_KEPT))) this.pictures.delete(time);
    await putKvRecord<Stored>(KV_PREFIX + this.id, { newest: this.newest!, pictures: [...this.pictures] });
  }

  private async restore(onPictures: () => void): Promise<void> {
    const stored = await getKvRecord<Stored>(KV_PREFIX + this.id).catch(() => null);
    if (!stored) return;
    for (const [time, picture] of stored.pictures) {
      if (picture.length === pictureSize(this.id)) this.pictures.set(time, picture);
    }
    this.newest = stored.newest;
    onPictures();
  }
}

/** One file per hour. Their names hold a quality digit, so they have to be looked up. */
class MeteoSwissFeed extends Feed {
  private readonly days = new Map<string, { files: Map<number, string>; isWhole: boolean }>();

  private async filesOf(day: string, fresh = false): Promise<Map<number, string>> {
    const known = this.days.get(day);
    if (known && !fresh) return known.files;
    const isWhole = Date.now() > Date.parse(`${day}T23:00Z`) + HOUR_MS;
    const files = new Map<number, string>();
    const item = (await this.loadJson(`${SWISS_ITEMS}/${day.replaceAll('-', '')}-ch`)) as {
      assets: Record<string, { href: string }>;
    };
    for (const name of Object.keys(item.assets).sort()) {
      const [, year, dayOfYear, hour] = name.match(/^cpc(\d\d)(\d{3})(\d\d)00\d_00060\..*h5$/) ?? [];
      if (hour) files.set(Date.UTC(2000 + Number(year), 0, Number(dayOfYear), Number(hour)), item.assets[name].href);
    }
    this.days.set(day, { files, isWhole });
    return files;
  }

  protected async findNewest(): Promise<number> {
    const now = Date.now();
    for (const day of [dayOfUtc(now), dayOfUtc(now - 24 * HOUR_MS)]) {
      // Just after midnight the new day has no list yet
      const files = await this.filesOf(day, true).catch(() => new Map<number, string>());
      if (files.size > 0) return Math.max(...files.keys());
    }
    throw new Error('MeteoSwiss lists no measurement');
  }

  protected async requestsFor(times: number[]): Promise<Request[]> {
    const out: Request[] = [];
    for (const time of times) {
      const day = dayOfUtc(time);
      let url = (await this.filesOf(day)).get(time);
      // The list may be from before this hour, such as after a night with the app in the background
      if (!url && !this.days.get(day)!.isWhole) url = (await this.filesOf(day, true)).get(time);
      if (url) out.push({ url, times: [time] });
    }
    return out;
  }
}

/** One file for any span of hours. The service allows 240 requests an hour. */
class GeosphereFeed extends Feed {
  protected async findNewest(): Promise<number> {
    const { end_time } = (await this.loadJson(`${GEOSPHERE}/metadata`)) as { end_time: string };
    const newest = Date.parse(end_time);
    if (Number.isNaN(newest)) throw new Error('GeoSphere names no newest measurement');
    return newest;
  }

  protected async requestsFor(times: number[]): Promise<Request[]> {
    const query = new URLSearchParams({
      parameters: 'tp', output_format: 'netcdf', bbox: GEOSPHERE_BBOX,
      start: minuteOfUtc(Math.min(...times)), end: minuteOfUtc(Math.max(...times)),
    });
    return [{ url: `${GEOSPHERE}?${query}`, times }];
  }
}

/** What was measured at a lattice point, for each step of a day. */
export interface MeasuredSeries {
  /** How much the measurement counts, 0 to 1. The rest is forecast. */
  weight: Float32Array;
  /** The measured part: mm per hour times its weight. */
  mm: Float32Array;
}

export class MeasuredPrecip {
  private readonly feeds: Feed[];
  /** What counts at each step of a day, by service, so that reading many points stays fast. */
  private steps: { version: number; days: Map<string, Array<ReturnType<Feed['at']>[]>> } = { version: 0, days: new Map() };
  private readonly trust = new Map<number, Record<PrecipSourceId, number>>();
  private version = 1;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(loadJson: LoadJson = loadJsonOnline, loadPictures: LoadPictures = loadPicturesOnline) {
    this.feeds = [
      new MeteoSwissFeed('meteoswiss', loadJson, loadPictures),
      new GeosphereFeed('geosphere', loadJson, loadPictures),
    ];
  }

  getVersion(): number {
    return this.version;
  }

  private trustOf(x: number, y: number): Record<PrecipSourceId, number> {
    const key = y * (LATTICE_COLS + 1) + x;
    let trust = this.trust.get(key);
    if (!trust) {
      const [w, s, e, n] = ALPS_WEATHER_BBOX;
      trust = trustAt(w + ((e - w) * x) / LATTICE_COLS, s + ((n - s) * y) / LATTICE_ROWS);
      this.trust.set(key, trust);
    }
    return trust;
  }

  private stepsOf(date: string) {
    if (this.steps.version !== this.version) this.steps = { version: this.version, days: new Map() };
    const { days } = this.steps;
    let day = days.get(date);
    if (!day) {
      const times = Array.from({ length: DAY_STEPS }, (_, h) => sliderTimeToUtc(date, h));
      day = this.feeds.map((feed) => times.map((t) => feed.at(t)));
      days.set(date, day);
    }
    return day;
  }

  /** The measurements of a day at a lattice point (in units of the finest level), or null without any. */
  seriesAt(date: string, level: number, x: number, y: number): MeasuredSeries | null {
    const trust = this.trustOf(x, y);
    let out: MeasuredSeries | null = null;
    for (const [f, steps] of this.stepsOf(date).entries()) {
      const { id } = this.feeds[f];
      const index = trust[id] > 0 ? pictureIndex(id, level, x, y) : -1;
      if (index < 0) continue;
      for (let h = 0; h < DAY_STEPS; h++) {
        const seen = steps[h];
        const mm = seen ? mmOfCode(seen.picture[index]) : NaN;
        if (Number.isNaN(mm)) continue;
        out ??= { weight: new Float32Array(DAY_STEPS), mm: new Float32Array(DAY_STEPS) };
        const share = trust[id] * seen!.weight;
        out.weight[h] += share;
        out.mm[h] += share * mm;
      }
    }
    return out;
  }

  /** Which hours of a day show measurements at a place. The newest one is that of the service that counts most there. */
  dayOf(date: string, lng: number, lat: number): ObservedDay {
    const trust = trustAt(lng, lat);
    const weights = Array.from({ length: 24 }, (_, h) => {
      const utc = sliderTimeToUtc(date, h);
      return this.feeds.reduce((sum, feed) => sum + trust[feed.id] * (feed.at(utc)?.weight ?? 0), 0);
    });
    const [main] = [...this.feeds].sort((a, b) => trust[b.id] - trust[a.id]);
    const isUsed = trust[main.id] >= 0.5 && main.newest !== null;
    const newestHour = isUsed ? 12 + (main.newest! - sliderTimeToUtc(date, 12)) / HOUR_MS : NaN;
    return { weights, newestHour: newestHour >= 0 && newestHour < 24 ? newestHour : null };
  }

  /**
   * Loads the measurements of some days that are missing, those around the shown hour first. Never
   * fails: without them the forecast stays. A rainy day is up to 9 MB for each service, so only
   * those are asked whose area is in view.
   */
  load(
    dates: string[],
    shownHour = 12,
    onPictures: () => void = () => {},
    view: [number, number, number, number] = ALPS_WEATHER_BBOX
  ): Promise<unknown> {
    const arrived = () => {
      this.version += 1;
      onPictures();
    };
    const first = dates.length > 0 ? sliderTimeToUtc(dates.reduce((a, b) => (a < b ? a : b)), 0) : Infinity;
    // Days far ahead need none
    if (first > Date.now() + PRECIP_FADE_MS) return this.queue;
    const shown = sliderTimeToUtc(dates[0], shownHour);
    const times = [...new Set(dates.flatMap((date) => Array.from({ length: DAY_STEPS }, (_, h) => sliderTimeToUtc(date, h))))]
      .sort((a, b) => Math.abs(a - shown) - Math.abs(b - shown));
    const inView = this.feeds.filter(({ id }) => isSourceInView(id, view));
    this.queue = this.queue.then(() => Promise.all(inView.map((feed) => feed.load(times, arrived))));
    return this.queue;
  }
}
