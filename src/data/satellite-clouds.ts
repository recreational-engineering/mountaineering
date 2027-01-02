import { ALPS_WEATHER_BBOX } from '../config/alps';
import { isDeviceOnline } from '../platform/ios';
import { FIELD_COLS, FIELD_ROWS, mixCloudFields, type CloudField } from './cloud-field';
import { getKvRecord, putKvRecord } from './offline-store';
import { sliderTimeToUtc } from './sun';

/**
 * Clouds that Meteosat really saw, for the hours that have passed: EUMETSAT's cloud mask and the
 * height of the cloud tops, every 15 minutes, by day and by night. The newest picture is about half
 * an hour old. After it, the clouds turn into the forecast within a few hours.
 */

const WMS_URL = 'https://view.eumetsat.int/geoserver';
const MASK_LAYER = 'msg_fes:clm';
const HEIGHT_LAYER = 'msg_fes:cth';
const HOUR_MS = 3_600_000;
/**
 * In a comparison with measured sunshine on six days, the newest picture and the forecast together
 * were better than either alone for about this long. Moving the clouds along added nothing.
 */
export const FADE_MS = 3 * HOUR_MS;
const CHECK_NEWEST_MS = 5 * 60_000;
const RETRY_MS = 60_000;
/** The service slows down when it gets many requests at once. */
const PARALLEL = 4;
const MAX_FAILURES = 3;
/** About 41 KB each. */
const MAX_KEPT = 50;
/** So many pictures around the shown hour are put on the map before the rest of the day is there. */
const FIRST_PICTURES = 3;
const KV_KEY = 'weather:satellite-clouds:v1';

/** Where the top of a cloud lies. The satellite sees no height in thin or broken clouds. */
export const enum TopLayer {
  Unknown,
  Low,
  Mid,
  Above4000,
}
const LOW_TOP_MAX_M = 2300;
const MID_TOP_MAX_M = 4000;

/** One byte per point of the cloud field: cover (0 to 63) times 4, plus the layer of the top. */
export type CloudPicture = Uint8Array;

/** RGBA pixels, north-west corner first. */
export type Pixels = Uint8Array | Uint8ClampedArray;
export type LoadPixels = (layer: string, time: string) => Promise<Pixels>;
export type FindNewest = () => Promise<number>;

interface Stored {
  newest: number;
  pictures: Array<[number, CloudPicture]>;
}

/** Color scale of the height layer, read off its legend: height in m, then red, green and blue. */
const HEIGHT_COLORS = [
  [320, 13, 5, 0],
  [1070, 79, 35, 0],
  [1440, 105, 45, 5],
  [1510, 113, 41, 26],
  [2000, 157, 18, 117],
  [2575, 192, 0, 192],
  [3000, 134, 0, 211],
  [3970, 4, 1, 253],
  [5530, 0, 169, 255],
  [6590, 0, 248, 226],
  [7750, 10, 194, 0],
  [10170, 254, 251, 0],
  [12650, 254, 3, 0],
  [13100, 226, 48, 48],
  [14060, 166, 160, 160],
  [16000, 255, 255, 255],
] as const;

/** The height that a color of the height layer stands for. */
export function heightOfColor(r: number, g: number, b: number): number {
  let best = Infinity;
  let heightM = 0;
  for (let i = 1; i < HEIGHT_COLORS.length; i++) {
    const [h0, r0, g0, b0] = HEIGHT_COLORS[i - 1];
    const [h1, r1, g1, b1] = HEIGHT_COLORS[i];
    const [dr, dg, db] = [r1 - r0, g1 - g0, b1 - b0];
    const along = ((r - r0) * dr + (g - g0) * dg + (b - b0) * db) / (dr * dr + dg * dg + db * db);
    const t = Math.max(0, Math.min(1, along));
    const distance = (r - r0 - t * dr) ** 2 + (g - g0 - t * dg) ** 2 + (b - b0 - t * db) ** 2;
    if (distance < best) {
      best = distance;
      heightM = h0 + t * (h1 - h0);
    }
  }
  return heightM;
}

function topLayer(heights: Pixels | null, pixel: number): TopLayer {
  if (!heights || heights[pixel + 3] < 128) return TopLayer.Unknown;
  const m = heightOfColor(heights[pixel], heights[pixel + 1], heights[pixel + 2]);
  return m < LOW_TOP_MAX_M ? TopLayer.Low : m < MID_TOP_MAX_M ? TopLayer.Mid : TopLayer.Above4000;
}

/** Turns both images into one picture on the raster of the cloud field. */
export function pictureOf(mask: Pixels, heights: Pixels | null): CloudPicture {
  const size = FIELD_COLS * FIELD_ROWS * 4;
  if (mask.length !== size || (heights && heights.length !== size)) throw new Error('Unexpected image size');
  const out = new Uint8Array(FIELD_COLS * FIELD_ROWS);
  for (let row = 0; row < FIELD_ROWS; row++) {
    for (let col = 0; col < FIELD_COLS; col++) {
      // Clouds are white, land is green and water blue. The mean takes the steps of the pixels away.
      let sum = 0;
      let weight = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const c = col + dx;
          const r = row + dy;
          if (c < 0 || r < 0 || c >= FIELD_COLS || r >= FIELD_ROWS) continue;
          const w = (2 - Math.abs(dx)) * (2 - Math.abs(dy));
          const pixel = (r * FIELD_COLS + c) * 4;
          if (mask[pixel + 3] < 128) throw new Error('The cloud mask has a gap');
          sum += w * mask[pixel];
          weight += w;
        }
      }
      const cover = Math.round((sum / weight / 255) * 63);
      // The image starts in the north, the field in the south
      out[(FIELD_ROWS - 1 - row) * FIELD_COLS + col] = cover * 4 + topLayer(heights, (row * FIELD_COLS + col) * 4);
    }
  }
  return out;
}

/**
 * The clouds of a picture. It says where there is cloud and how high the tops are. Base, thickness
 * and the clouds hidden below the top come from the forecast for the same hour.
 */
export function observedField(forecast: CloudField, picture: CloudPicture): CloudField {
  const low = forecast.low.slice();
  const mid = forecast.mid.slice();
  for (let i = 0; i < picture.length; i++) {
    const o = i * 4;
    const cover = (picture[i] >> 2) / 63;
    let top: TopLayer = picture[i] & 3;
    const [a, b, c] = [low[o], mid[o], low[o + 3]];
    if (top === TopLayer.Unknown) {
      const strongest = Math.max(a, b, c);
      top = strongest < 0.3 || strongest === a ? TopLayer.Low : strongest === b ? TopLayer.Mid : TopLayer.Above4000;
    }
    const of = (layer: TopLayer, predicted: number) => (layer === top ? cover : layer < top ? cover * predicted : 0);
    low[o] = of(TopLayer.Low, a);
    mid[o] = of(TopLayer.Mid, b);
    low[o + 3] = of(TopLayer.Above4000, c);
  }
  return { low, mid };
}

const isoOf = (utcMs: number) => new Date(utcMs).toISOString().slice(0, 19) + 'Z';

async function request(url: string): Promise<Response> {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`EUMETSAT HTTP ${res.status}`);
  return res;
}

const findNewestOnline: FindNewest = async () => {
  const path = MASK_LAYER.replace(':', '/');
  const xml = await (await request(`${WMS_URL}/${path}/wms?service=WMS&version=1.3.0&request=GetCapabilities`)).text();
  const newest = Date.parse(xml.match(/<Dimension name="time" default="([^"]+)"/)?.[1] ?? '');
  if (Number.isNaN(newest)) throw new Error('EUMETSAT names no newest picture');
  return newest;
};

const loadPixelsOnline: LoadPixels = async (layer, time) => {
  const [west, south, east, north] = ALPS_WEATHER_BBOX;
  // Half a step more on each side puts the centre of each pixel on a point of the field
  const dx = (east - west) / (FIELD_COLS - 1) / 2;
  const dy = (north - south) / (FIELD_ROWS - 1) / 2;
  const query = new URLSearchParams({
    service: 'WMS', version: '1.1.1', request: 'GetMap', layers: layer, styles: '', srs: 'EPSG:4326',
    bbox: [west - dx, south - dy, east + dx, north + dy].join(','),
    width: String(FIELD_COLS), height: String(FIELD_ROWS), format: 'image/png', transparent: 'true', time,
  });
  const res = await request(`${WMS_URL}/wms?${query}`);
  // Errors come as XML with status 200
  if (!res.headers.get('content-type')?.startsWith('image/png')) throw new Error(`EUMETSAT has no picture of ${time}`);
  const image = await createImageBitmap(await res.blob(), { colorSpaceConversion: 'none' });
  const canvas = document.createElement('canvas');
  canvas.width = FIELD_COLS;
  canvas.height = FIELD_ROWS;
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  context.drawImage(image, 0, 0);
  image.close();
  return context.getImageData(0, 0, FIELD_COLS, FIELD_ROWS).data;
};

/** What observations contribute to a day on the time slider. */
export interface ObservedDay {
  /** For each hour from 0 to 23, how much of what is shown was observed: 1 is all, 0 is pure forecast. */
  weights: number[];
  /** Time of the newest observation, as an hour with fraction, if that was on this day. */
  newestHour: number | null;
}

export class SatelliteClouds {
  private readonly pictures = new Map<number, CloudPicture>();
  private newest: number | null = null;
  private nextCheck = 0;
  private pausedUntil = 0;
  private version = 1;
  private restored: Promise<void> | null = null;
  private queue: Promise<void> = Promise.resolve();
  /** What counts at an hour, so that reading many points stays fast. */
  private steps: { version: number; seen: Map<string, { picture: CloudPicture; weight: number } | null> } = { version: 0, seen: new Map() };
  private readonly shown = new Map<string, { forecast: CloudField; picture: CloudPicture; weight: number; field: CloudField }>();

  constructor(
    private readonly findNewest: FindNewest = findNewestOnline,
    private readonly loadPixels: LoadPixels = loadPixelsOnline
  ) {}

  getVersion(): number {
    return this.version;
  }

  /** The picture that counts at a moment and its weight against the forecast. */
  private at(utcMs: number): { picture: CloudPicture; weight: number } | null {
    if (this.newest === null) return null;
    const age = Math.max(0, utcMs - this.newest);
    const weight = 1 - age / FADE_MS;
    const picture = weight > 0 ? this.pictures.get(Math.min(utcMs, this.newest)) : undefined;
    return picture ? { picture, weight } : null;
  }

  /** Which hours of a day show what the satellite saw. Hours whose picture is missing count as forecast. */
  dayOf(date: string): ObservedDay {
    const weights = Array.from({ length: 24 }, (_, h) => this.at(sliderTimeToUtc(date, h))?.weight ?? 0);
    const newestHour = this.newest === null ? NaN : 12 + (this.newest - sliderTimeToUtc(date, 12)) / HOUR_MS;
    return { weights, newestHour: newestHour >= 0 && newestHour < 24 ? newestHour : null };
  }

  /** How much of the sky the satellite saw covered (0 to 1) at a point of the cloud field, and its weight against the forecast. */
  coverAt(date: string, hour: number, col: number, row: number): { cover: number; weight: number } | null {
    if (this.steps.version !== this.version) this.steps = { version: this.version, seen: new Map() };
    const key = `${date}/${hour}`;
    let seen = this.steps.seen.get(key);
    if (seen === undefined) this.steps.seen.set(key, (seen = this.at(sliderTimeToUtc(date, hour))));
    if (!seen) return null;
    const c0 = Math.min(FIELD_COLS - 2, Math.floor(col));
    const r0 = Math.min(FIELD_ROWS - 2, Math.floor(row));
    const read = (c: number, r: number) => (seen.picture[r * FIELD_COLS + c] >> 2) / 63;
    const [tx, ty] = [col - c0, row - r0];
    const cover =
      (read(c0, r0) * (1 - tx) + read(c0 + 1, r0) * tx) * (1 - ty) +
      (read(c0, r0 + 1) * (1 - tx) + read(c0 + 1, r0 + 1) * tx) * ty;
    return { cover, weight: seen.weight };
  }

  /** The clouds of a forecast hour (`YYYY-MM-DDTHH`), corrected by what the satellite saw. */
  apply(forecast: CloudField, hour: string): CloudField {
    const seen = this.at(sliderTimeToUtc(hour.slice(0, 10), Number(hour.slice(11, 13))));
    if (!seen) return forecast;
    const known = this.shown.get(hour);
    if (known?.forecast === forecast && known.picture === seen.picture && known.weight === seen.weight) return known.field;
    const field = mixCloudFields(forecast, observedField(forecast, seen.picture), seen.weight);
    this.shown.delete(hour);
    this.shown.set(hour, { forecast, ...seen, field });
    if (this.shown.size > 26) this.shown.delete(this.shown.keys().next().value!);
    return field;
  }

  /**
   * Loads the pictures of some days that are missing, those around the shown hour first. Never
   * fails: without a picture the forecast stays.
   */
  load(dates: string[], shownHour = 12, onPictures: () => void = () => {}): Promise<void> {
    this.queue = this.queue.then(() => this.loadNow(dates, shownHour, onPictures)).catch((err) => {
      console.warn('[satellite clouds]', err);
      this.pausedUntil = Date.now() + RETRY_MS;
    });
    return this.queue;
  }

  private async loadNow(dates: string[], shownHour: number, onPictures: () => void): Promise<void> {
    this.restored ??= this.restore();
    await this.restored;
    if (!isDeviceOnline() || Date.now() < this.pausedUntil || dates.length === 0) return;
    // Days far ahead need no picture
    const firstHour = sliderTimeToUtc(dates.reduce((a, b) => (a < b ? a : b)), 0);
    if (firstHour > Date.now() + FADE_MS) return;
    if (Date.now() >= this.nextCheck) {
      const newest = await this.findNewest();
      this.nextCheck = Date.now() + CHECK_NEWEST_MS;
      if (newest !== this.newest) {
        // The older picture stays until the new one is there
        if (!this.pictures.has(newest)) await this.loadPicture(newest);
        this.newest = newest;
        this.version += 1;
        onPictures();
        await this.save();
      }
    }
    const newest = this.newest!;
    const shown = sliderTimeToUtc(dates[0], shownHour);
    const todo = dates
      .flatMap((date) => Array.from({ length: 25 }, (_, h) => sliderTimeToUtc(date, h)))
      .filter((t, i, all) => t <= newest && !this.pictures.has(t) && all.indexOf(t) === i)
      .sort((a, b) => Math.abs(a - shown) - Math.abs(b - shown))
      .slice(0, MAX_KEPT - 1);
    if (todo.length === 0) return;
    let failures = 0;
    const loadAll = async (times: number[]) => {
      let next = 0;
      let loaded = 0;
      const work = async () => {
        while (next < times.length && failures < MAX_FAILURES) {
          const time = times[next++];
          try {
            await this.loadPicture(time);
            loaded++;
          } catch (err) {
            failures++;
            console.warn(`[satellite clouds] ${isoOf(time)}:`, err);
          }
        }
      };
      await Promise.all(Array.from({ length: PARALLEL }, work));
      if (loaded === 0) return;
      this.version += 1;
      onPictures();
    };
    await loadAll(todo.slice(0, FIRST_PICTURES));
    await loadAll(todo.slice(FIRST_PICTURES));
    if (failures > 0) this.pausedUntil = Date.now() + RETRY_MS;
    await this.save();
  }

  private async loadPicture(utcMs: number): Promise<void> {
    const time = isoOf(utcMs);
    const [mask, heights] = await Promise.all([
      this.loadPixels(MASK_LAYER, time),
      // The mask alone is still worth showing
      this.loadPixels(HEIGHT_LAYER, time).catch(() => null),
    ]);
    this.pictures.set(utcMs, pictureOf(mask, heights));
  }

  /** Keeps the pictures for the next start and for use without a connection, except the oldest ones. */
  private async save(): Promise<void> {
    const times = [...this.pictures.keys()].sort((a, b) => a - b);
    for (const time of times.slice(0, Math.max(0, times.length - MAX_KEPT))) this.pictures.delete(time);
    await putKvRecord<Stored>(KV_KEY, { newest: this.newest!, pictures: [...this.pictures] });
  }

  private async restore(): Promise<void> {
    const stored = await getKvRecord<Stored>(KV_KEY).catch(() => null);
    if (!stored) return;
    for (const [time, picture] of stored.pictures) this.pictures.set(time, picture);
    this.newest = stored.newest;
    this.version += 1;
  }
}
