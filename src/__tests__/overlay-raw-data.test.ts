import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLOUD_ABOVE_RED_RGBA,
  CLOUD_CLEAR_GREEN_RGBA,
  EAWS_DANGER_SCALE,
  groundTempToRgba,
  precipSkyToRgba,
} from '../config/scales';
import { cloudPinValue } from '../data/pin-values';
import { lngLatToTilePixel, metersPerPixelAtLat } from '../data/dem';
import { computeSlabs1LR } from '../data/slabs';
import { isZoneActive, PlaceStore } from '../data/places';
import { deriveSnowQualitySeries } from '../data/snow-quality';
import { loadTerrainWindow, renderSurfaceTile, windTerrainFactor } from '../data/surface-tile';
import type { SurfaceLayerId } from '../data/surface-weather';
import type { LayerId } from '../types';
import { forecastCheck, mean, PLACES, spotsAround, terrainAt, type Place, type RawCell } from './overlay-fixtures';
import { recordedSnowMap, snowCheck, type RawImage } from './snow-fixtures';
import { bulletins, moveTo, OVERLAYS, readOverlay, startSession, zoneStore, type Session } from './overlay-readings';
import bavarianReserves from './fixtures/bavarian-reserves.json';
import rawZoneData from './fixtures/zones-raw.json';

const rawZones = rawZoneData as unknown as Array<{ tags: Record<string, string | undefined>; polygons: number[][][][] }>;

/**
 * Compares what every overlay draws at five places with untouched source data: the cells of the
 * weather model next to the place, the terrain heights and the avalanche bulletins. Before each
 * publication the deployment runs this on the forecast that it is about to publish.
 */
const { date } = forecastCheck;
const HOURS = PLACES[0].checks.map((c) => c.hour);
const LAPSE = 0.0065;
const time = (hour: number) => `${date}T${String(hour).padStart(2, '0')}:00`;

let session: Session;
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse(forecastCheck.index.createdAt) + 60_000, toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function expectWithin(value: number, raw: number[], tolerance: number, what: string) {
  expect(value, what).toBeGreaterThanOrEqual(Math.min(...raw) - tolerance);
  expect(value, what).toBeLessThanOrEqual(Math.max(...raw) + tolerance);
}

/** Least wind speed on the way from one cell to another, with the wind blended in a straight line. */
function slowestBetween(a: RawCell, b: RawCell): number {
  const [du, dv] = [b.u - a.u, b.v - a.v];
  const t = Math.max(0, Math.min(1, -(a.u * du + a.v * dv) / (du * du + dv * dv || 1)));
  return Math.hypot(a.u + t * du, a.v + t * dv);
}

/** One drawn pixel of the finest zoom, and the terrain below it. */
async function pixel(place: Place, layer: SurfaceLayerId, hour: number) {
  const z = 14;
  const { x, y, px, py } = lngLatToTilePixel(place.lng, place.lat, z, 256);
  const terrain = await loadTerrainWindow(layer, z, x, y, terrainAt(place.name));
  const { values, rgba } = renderSurfaceTile({ layer, z, x, y, time: time(hour), store: session.surface, terrain });
  const p = py * 256 + px;
  const width = 256 + 2 * (terrain?.halo ?? 0);
  return {
    value: values[p],
    color: Array.from(rgba.subarray(p * 4, p * 4 + 4)),
    groundM: terrain ? terrain.elevations[(py + terrain.halo) * width + px + terrain.halo] : NaN,
    windFactor: (fromDeg: number) => windTerrainFactor(terrain!, px, py, fromDeg),
  };
}

/** Snow that fell in the hours up to noon, from the model cells around the place. The recorded history ends there. */
async function checkNewSnow(place: Place, layer: 'new-snow-24' | 'new-snow-72', hours: number) {
  const { groundM } = await pixel(place, 'temp', 12);
  const last = place.history.slice(-hours);
  expect(last).toHaveLength(hours);
  // Each hour lies between the least and the most that fell on the nearest model cells. How much of
  // it is snow depends on the height, and the forecast points around a place stand higher or lower.
  let [least, most] = [0, 0];
  for (const cells of last) {
    const fell = cells.flatMap(([, , water, limit]) =>
      [-300, 0, 300, 600].map((m) => water * Math.max(0, Math.min(1, (groundM + m - (limit ?? 0) + 200) / 400)) * 0.7)
    );
    least += Math.min(...fell);
    most += Math.max(...fell);
  }
  const { value } = await pixel(place, layer, 12);
  expectWithin(value, [least, most], 0.5 + most * 0.05, `new snow of ${hours} hours`);
}

type Check = (place: Place, cells: RawCell[], hour: number) => Promise<void> | void;

/** One check for every overlay of the app. The type does not allow to leave one out. */
const CHECKS: Record<LayerId, Check> = {
  temp: async (place, cells, hour) => {
    const { value, color, groundM } = await pixel(place, 'temp', hour);
    const raw = cells.filter((c) => c.height !== null).map((c) => c.temp + LAPSE * (c.height! - groundM));
    expectWithin(value, raw, 0.7, 'temperature at the height of the ground');
    groundTempToRgba(value).forEach((c, i) => expect(Math.abs(c - color[i])).toBeLessThanOrEqual(3));
  },
  wind: async (place, cells, hour) => {
    const east = mean(cells.map((c) => c.u));
    const north = mean(cells.map((c) => c.v));
    const fromDeg = session.surface.sampleWindFromDeg(place.lng, place.lat, time(hour))!;
    const { value, windFactor } = await pixel(place, 'wind', hour);
    const kmh = value / windFactor(fromDeg);
    const speeds = [...cells.map((c) => Math.hypot(c.u, c.v)), Math.hypot(east, north)];
    // Between two cells with different directions the wind is weaker than in both
    const between = cells.flatMap((a) => cells.map((b) => slowestBetween(a, b)));
    expectWithin(kmh, [...speeds, ...between].map((v) => v * 3.6), 1.5, 'wind speed without the effect of the terrain');
    if (Math.hypot(east, north) > 0.7 * Math.max(...speeds)) {
      const raw = (Math.atan2(-east, -north) * 180) / Math.PI;
      const turn = Math.abs(((fromDeg - raw + 540) % 360) - 180);
      expect(turn, 'wind direction').toBeLessThan(35);
    }
  },
  precip: async (place, cells, hour) => {
    const { value, color } = await pixel(place, 'precip', hour);
    expectWithin(value, cells.map((c) => c.water), 0.1, 'precipitation');
    const at = (field: 'cloud' | 'snow' | 'lightning') =>
      session.surface.sample(field, place.lng, place.lat, time(hour))!.value;
    expectWithin(at('cloud'), cells.map((c) => c.cloud), 1, 'cloud');
    expectWithin(at('lightning'), cells.map((c) => Number(c.cape >= 800)), 0.01, 'lightning');
    const groundM = (await pixel(place, 'temp', hour)).groundM;
    const limits = cells.map((c) => c.snowLimit ?? 0);
    if (groundM > Math.max(...limits) + 500) expect(at('snow'), 'all of it is snow').toBeCloseTo(value, 0);
    if (groundM < Math.min(...limits) - 500) expect(at('snow'), 'none of it is snow').toBeLessThan(0.06 + value * 0.05);
    const sky = { mmh: value, cloudPct: at('cloud'), snowMmh: at('snow'), lightning: at('lightning') };
    precipSkyToRgba(sky).forEach((c, i) => expect(Math.abs(c - color[i])).toBeLessThanOrEqual(4));
  },
  'snow-height': async (place, cells, hour) => {
    const { value } = await pixel(place, 'snow-height', hour);
    const cm = cells.map((c) => c.depth * 100);
    expectWithin(value, cm, 1 + Math.max(...cm) * 0.02, 'snow height');
  },
  'snow-quality': async (place, _, hour) => {
    // The recorded history ends at noon
    if (hour !== 12) return;
    const { groundM: placeM } = await pixel(place, 'temp', 12);
    // Rain or snow depends on the height, and the forecast points around a place stand higher or lower
    const score = (k: number, groundM: number) => {
      const hours = place.history.map((cells) => cells[k]);
      const snowShare = ([, , , limit]: (typeof hours)[number]) =>
        Math.max(0, Math.min(1, (groundM - (limit ?? 0) + 200) / 400));
      const series = (f: (h: (typeof hours)[number]) => number) => Float32Array.from(hours, f);
      const { snowQuality } = deriveSnowQualitySeries(
        series((h) => h[4] * 100),
        series((h) => h[2] * snowShare(h) * 0.7),
        series((h) => h[2] * (1 - snowShare(h))),
        series((h) => h[0] + LAPSE * ((h[1] ?? groundM) - groundM))
      );
      return snowQuality[hours.length - 1];
    };
    const scores = [0, 1, 2, 3].flatMap((k) => [-300, 0, 300, 600].map((m) => score(k, placeM + m)));
    expectWithin((await pixel(place, 'snow-quality', 12)).value, scores, 15, 'snow quality');
  },
  'new-snow-24': (place, _, hour) => (hour === 12 ? checkNewSnow(place, 'new-snow-24', 24) : undefined),
  'new-snow-72': (place, _, hour) => (hour === 12 ? checkNewSnow(place, 'new-snow-72', 72) : undefined),
  cloud: (place, _, hour) => {
    const field = session.clouds.getField(null, time(hour));
    const { clouds, cloudsWide } = place.checks.find((c) => c.hour === hour)!;
    const drawn = session.files.cloudColumns(date, hour)!(
      Math.round(((place.lng - 4.5) / 13) * 256),
      Math.round(((place.lat - 43.5) / 5) * 160)
    )!;
    (['low', 'mid', 'high'] as const).forEach((kind, k) => {
      const [least, average, most] = clouds[k];
      // The file has steps of 4 %
      expectWithin(drawn[kind] * 100, [least, most], 2.5, `${kind} cloud`);
      // The app weights near cells more
      expect(Math.abs(drawn[kind] * 100 - average), `${kind} cloud, compared with the mean`).toBeLessThan(40);
    });
    // Below a closed sky all is red, below a clear one all is green
    const pins = spotsAround(place, 400, 5).map(([lng, lat]) => cloudPinValue(field, lng, lat, 0)!.color);
    const css = ([r, g, b]: readonly number[]) => `rgb(${r}, ${g}, ${b})`;
    if (cloudsWide.some(([least]) => least > 98)) expect(new Set(pins)).toEqual(new Set([css(CLOUD_ABOVE_RED_RGBA)]));
    if (cloudsWide.every(([, , most]) => most < 1)) expect(new Set(pins)).toEqual(new Set([css(CLOUD_CLEAR_GREEN_RGBA)]));
  },
  sun: async (place, _, hour) => {
    for (const at of new Set([hour, 10, 14.5])) {
      const drawn = await readOverlay('sun', session, place, 13, at, 300);
      const raw = await rawSunlight(place, at, 300);
      expect(Math.abs(mean(drawn) - mean(raw)), `share of sunlit ground at ${at}:00`).toBeLessThan(0.06);
      const wrong = drawn.filter((v, i) => Math.abs(v - raw[i]) > 0.6).length;
      expect(wrong / drawn.length, `spots that differ at ${at}:00`).toBeLessThan(0.08);
    }
  },
  slope: async (place) => {
    const { drawn, raw } = await slopesAt('slope', place);
    const off = drawn.map((v, i) => Math.abs(v - raw[i]));
    expect(Math.abs(mean(drawn) - mean(raw)), 'mean slope').toBeLessThan(0.7);
    expect([...off].sort((a, b) => a - b)[Math.floor(off.length * 0.9)], 'slope at nearly every spot').toBeLessThan(3);
  },
  'avalanche-detail': async (place) => {
    const { drawn, raw, ground, danger } = await slopesAt('avalanche-detail', place);
    const { morning, bounds } = rawBulletin(place);
    if (morning === 0) return void expect(Math.max(...drawn)).toBe(0);
    // Nothing is rated on gentle ground
    if (Math.max(...raw) < 20) expect(Math.max(...drawn)).toBe(0);
    const steep = raw.map((_, i) => i).filter((i) => raw[i] > 35 && raw[i] < 60 && danger[i] > 0);
    if (steep.length < 40) return;
    const scores = steep.map((i) => drawn[i]);
    expect(scores.filter((v) => v > 0).length / scores.length, 'share of steep ground that is rated').toBeGreaterThan(0.95);
    // Steep ground gets the exposure of its danger level, slope and height, on an aspect that the
    // bulletin names at most and on another one at least. A level has steps of a third.
    const exposure = (i: number, slope: number, level: number, aof: number) =>
      bounds.map(
        (dceM) =>
          computeSlabs1LR({ msa40Deg: slope, elevationM: ground[i], dangerLevel: level, dceM: dceM(ground[i]), aof }).exposureScore
      );
    const steepest = Math.max(...raw);
    const least = steep.map((i) => Math.min(...exposure(i, raw[i] - 3, Math.max(1, morning - 0.34), 0)));
    const most = steep.map((i) => Math.max(...exposure(i, steepest, Math.min(5, morning + 0.34), 1)));
    expect(mean(scores), 'least exposure').toBeGreaterThanOrEqual(mean(least) - 0.02);
    expect(mean(scores), 'highest exposure').toBeLessThanOrEqual(mean(most) + 0.02);
  },
  'satellite-snow': async (place, _, hour) => {
    if (hour !== 12) return;
    const { images } = snowCheck.places.find((p) => p.name === place.name)!;
    expect(images.length, 'satellite images').toBeGreaterThan(0);
    const { x, y } = lngLatToTilePixel(place.lng, place.lat, 11, 512);
    expect(await recordedSnowMap().loadTile(11, x, y), 'tile').not.toBeNull();
    const drawn = await Promise.all(spotsAround(place, 400).map(([lng, lat]) => recordedSnowMap().at(lng, lat)));
    // Snow reflects green light and swallows short infrared, whatever ESA's own class says
    const isSnow = ({ green, swir }: RawImage, i: number) => green[i] > swir[i] * 2.33 && green[i] > 500;
    const dayOf = (i: number) => (drawn[i] ? Date.parse(drawn[i].date) / 86_400_000 : 0);
    const spots = drawn.map((_, i) => i);
    const days = [...new Set(images.map((image) => image.day))];
    for (const day of days) {
      const own = spots.filter((i) => dayOf(i) === day);
      // A drawn pixel is the mean of several raw ones, so single spots at the edge of the snow differ
      if (own.length < 150) continue;
      const near = images.filter((image) => image.day === day).map((image) => {
        const raw = own.map((i) => Number(isSnow(image, i)));
        const same = own.filter((i, k) => drawn[i]!.hasSnow === Boolean(raw[k])).length / own.length;
        return { same, off: Math.abs(mean(raw) - mean(own.map((i) => Number(drawn[i]!.hasSnow)))) };
      });
      const best = near.reduce((a, b) => (b.same > a.same ? b : a));
      expect(best.same, `spots with the same answer as the image of day ${day}`).toBeGreaterThan(0.7);
      expect(best.off, `share of snow compared with the image of day ${day}`).toBeLessThan(0.25);
    }
    // An image that shows all of the place replaces older ones, but for the surroundings of clouds
    const clear = images.find(({ scl }) => scl.every((c) => [4, 5, 7, 11].includes(c)));
    if (clear) expect(spots.filter((i) => dayOf(i) < clear.day).length / spots.length, 'spots from an older image').toBeLessThan(0.5);
  },
  // OpenStreetMap has no closed area at these places. Real ones are compared below
  // Two lie at a reserve: 56% of the raw spots at Kitzsteinhorn are in the national park Hohe Tauern, 8% at Aachensee in the
  // nature park Karwendel
  zones: async (place) =>
    expect(mean(await readOverlay('zones', session, place, 14))).toBeCloseTo({ Kitzsteinhorn: 0.56, Aachensee: 0.08 }[place.name] ?? 0, 1),
  'avalanche-official': (place) => {
    const { level, region } = rawBulletin(place);
    const shown = session.avalanche.lookupAtPoint(place.lng, place.lat)!;
    expect(shown.regionId).toBe(region);
    expect(shown.maxLevel).toBe(level);
    expect(shown.fillColor).toBe(EAWS_DANGER_SCALE[level].color);
  },
};

/** Warning region of each place, looked up on the map of the European Avalanche Warning Services. */
const REGIONS: Record<string, [group: string, region: string]> = {
  Zugspitze: ['DE-BY', 'DE-BY-30'],
  Innsbruck: ['AT-07', 'AT-07-14-04'],
  Aachensee: ['AT-07', 'AT-07-04-02'],
  Kitzsteinhorn: ['AT-05', 'AT-05-10'],
  Matterhorn: ['CH', 'CH-4222'],
};
const DANGER = ['no_rating', 'low', 'moderate', 'considerable', 'high', 'very_high'];

interface RawBounds {
  elevation?: { lowerBound?: string; upperBound?: string };
}
interface RawBulletin {
  regions: Array<{ regionID: string }>;
  dangerRatings?: Array<RawBounds & { mainValue: string; validTimePeriod?: string }>;
  avalancheProblems?: RawBounds[];
}

/** What the untouched bulletin says for the region of a place. */
function rawBulletin(place: Place) {
  const [group, region] = REGIONS[place.name];
  const own = (bulletins[group] as RawBulletin[]).filter((b) => b.regions.some((r) => r.regionID === region));
  const { dangerRatings = [], avalancheProblems = [] } = own[own.length - 1] ?? {};
  const highest = (ratings: typeof dangerRatings) => Math.max(0, ...ratings.map((r) => DANGER.indexOf(r.mainValue)));
  const metres = (bound: string) => (bound.toLowerCase() === 'treeline' ? 1900 : Number(bound));
  const level = highest(dangerRatings);
  /** Metres inside each height limit that the bulletin names for the highest danger, or else for its problems. */
  const bounds: Array<(groundM: number) => number> = [];
  const top = dangerRatings.filter((r) => highest([r]) === level && (r.elevation?.lowerBound || r.elevation?.upperBound));
  for (const { elevation } of top.length ? top : avalancheProblems) {
    const { lowerBound, upperBound } = elevation ?? {};
    if (lowerBound) bounds.push((groundM) => groundM - metres(lowerBound));
    if (upperBound) bounds.push((groundM) => metres(upperBound) - groundM);
  }
  if (bounds.length === 0) bounds.push(() => 0);
  return { region, level, morning: highest(dangerRatings.filter((r) => r.validTimePeriod !== 'later')) || level, bounds };
}

/**
 * 1 where the sun shines, 0 in the shadow. Independent of the app: the sun from the textbook formulas for
 * its declination and the equation of time, and the line of sight in steps of 10 m through recorded heights.
 */
async function rawSunlight(place: Place, hour: number, halfM: number): Promise<number[]> {
  const day = Math.floor((Date.parse(date) - Date.parse(`${date.slice(0, 4)}-01-01`)) / 86_400_000) + 1;
  const isSummerTime = new Date(`${date}T12:00:00Z`).toLocaleString('en-GB', { timeZone: 'Europe/Vienna', hour: '2-digit' }) === '14';
  const utc = hour - (isSummerTime ? 2 : 1);
  const g = ((2 * Math.PI) / 365) * (day - 1 + (utc - 12) / 24);
  const [s, c] = [Math.sin, Math.cos];
  const decl =
    0.006918 - 0.399912 * c(g) + 0.070257 * s(g) - 0.006758 * c(2 * g) + 0.000907 * s(2 * g) - 0.002697 * c(3 * g) + 0.00148 * s(3 * g);
  const equationMin = 229.18 * (0.000075 + 0.001868 * c(g) - 0.032077 * s(g) - 0.014615 * c(2 * g) - 0.040849 * s(2 * g));
  const hourAngle = ((utc * 60 + equationMin + 4 * place.lng) / 4 - 180) * (Math.PI / 180);
  const lat = (place.lat * Math.PI) / 180;
  const height = Math.asin(s(lat) * s(decl) + c(lat) * c(decl) * c(hourAngle));
  const azimuth = Math.atan2(-s(hourAngle) * c(decl), c(lat) * s(decl) - s(lat) * c(decl) * c(hourAngle));
  const spots = spotsAround(place, halfM);
  if (height <= 0) return spots.map(() => 0);

  const tiles = new Map<string, Promise<Float32Array>>();
  const heightAt = async (z: number, lng: number, la: number) => {
    const { x, y, px, py } = lngLatToTilePixel(lng, la, z, 512);
    const key = `${z}/${x}/${y}`;
    if (!tiles.has(key)) tiles.set(key, terrainAt(place.name)(z, x, y).then((t) => t.elevations));
    return (await tiles.get(key)!)[py * 512 + px];
  };
  return Promise.all(
    spots.map(async ([lng, la]) => {
      const ground = await heightAt(13, lng, la);
      for (let d = 15; d < 12_000; d += d < 400 ? 10 : 40) {
        const ray = ground + d * Math.tan(height) + (d * d * 0.87) / (2 * 6_371_000);
        if (ray > 4900) break;
        const at = [lng + (d * s(azimuth)) / (111_320 * c(lat)), la + (d * c(azimuth)) / 111_200] as const;
        if ((await heightAt(d < 400 ? 13 : d < 3000 ? 11 : 9, ...at)) > ray) return 0;
      }
      return 1;
    })
  );
}

/** What a layer draws at spots around a place, and the slope there. */
async function slopesAt(id: 'slope' | 'avalanche-detail', place: Place) {
  const drawn = await readOverlay(id, session, place, 14, 12, 300);
  const fits = await planeFits(place, 300);
  const raw = fits.map((f) => f.slope);
  // Next to the edge of a terrain tile there is nothing to lay the plane through
  const known = raw.map((_, i) => i).filter((i) => !Number.isNaN(raw[i]));
  expect(known.length).toBeGreaterThan(raw.length * 0.9);
  const spots = spotsAround(place, 300);
  const danger = spots.map(([lng, lat]) => session.avalanche.lookupAtPoint(lng, lat)?.maxLevel ?? 0);
  const [d, r, g, l] = [drawn, raw, fits.map((f) => f.height), danger].map((v) => known.map((i) => v[i]));
  return { drawn: d, raw: r, ground: g, danger: l };
}

/** Height and slope at each spot, the slope from a plane laid through the 3 x 3 nearest terrain heights by least squares. */
async function planeFits(place: Place, halfM: number) {
  const z = 13;
  return Promise.all(
    spotsAround(place, halfM).map(async ([lng, lat]) => {
      const { x, y, px, py } = lngLatToTilePixel(lng, lat, z, 512);
      const { elevations } = await terrainAt(place.name)(z, x, y);
      let [east, south] = [0, 0];
      for (let j = -1; j <= 1; j++) {
        for (let i = -1; i <= 1; i++) {
          const h = elevations[(py + j) * 512 + px + i];
          east += (h * i) / 6;
          south += (h * j) / 6;
        }
      }
      const slope = (Math.atan(Math.hypot(east, south) / metersPerPixelAtLat(lat, z, 512)) * 180) / Math.PI;
      return { height: elevations[py * 512 + px], slope };
    })
  );
}

it('has no lasting error in the clouds over all places and hours', async () => {
  session = await startSession();
  await session.clouds.ensureView([PLACES[0].lng, PLACES[0].lat], 10, [date]);
  for (const [k, kind] of (['low', 'mid', 'high'] as const).entries()) {
    const errors = PLACES.flatMap((place) =>
      place.checks.map(({ hour, clouds }) => {
        const x = Math.round(((place.lng - 4.5) / 13) * 256);
        const y = Math.round(((place.lat - 43.5) / 5) * 160);
        return session.files.cloudColumns(date, hour)!(x, y)![kind] * 100 - clouds[k][1];
      })
    );
    expect(Math.abs(mean(errors)), kind).toBeLessThan(12);
    expect(mean(errors.map(Math.abs)), kind).toBeLessThan(20);
  }
});

describe.each(PLACES)('Raw data at $name', (place) => {
  beforeEach(async () => {
    session = await startSession();
    await moveTo(session, place, 13, 'desktop');
  });

  it.each(OVERLAYS)('%s shows what its source says', async (id) => {
    for (const hour of HOURS) {
      await CHECKS[id](place, place.checks.find((c) => c.hour === hour)!.cells, hour);
    }
  }, 20_000);
});

describe('Reserves of Bavaria compared with the official list', () => {
  it('shows every one of them', () => {
    expect(bavarianReserves.length).toBeGreaterThan(300);
    const missing = bavarianReserves.filter(([, name, lng, lat]) => !zoneStore.zonesAt(lng as number, lat as number).some((z) => z.name === name));
    expect(missing).toEqual([]);
  });

  it('draws each on the map all year', () => {
    const drawn = new PlaceStore('/');
    drawn.zones = zoneStore.zones.filter((zone) => !zone.inside && isZoneActive(zone, '2027-07-15'));
    expect(bavarianReserves.filter(([, , lng, lat]) => drawn.zonesAt(lng as number, lat as number).length === 0)).toEqual([]);
  });
});

describe('Protected areas compared with untouched areas of OpenStreetMap and BAFU', () => {
  /** What the tags of each area say, read by a person. */
  const RULES: Record<string, Array<[date: string, rule: string | undefined]>> = {
    'Gebietsverbot und Wegegebot': [['2026-12-01', 'closed'], ['2027-05-31', 'closed'], ['2027-06-01', 'paths']],
    'Krün-West': [['2026-12-14', undefined], ['2026-12-15', 'closed'], ['2027-04-15', 'closed'], ['2027-04-16', undefined]],
    'Wald-Wild-Schongebiet': [['2027-01-15', 'avoid'], ['2027-07-15', undefined]],
    'Schutzzone Gams/Steinbock': [['2026-11-30', undefined], ['2026-12-31', 'avoid'], ['2027-04-15', 'avoid'], ['2027-04-16', undefined]],
    'Naturschutzgebiet Vilsalpsee': [['2027-01-15', 'reserve'], ['2027-07-15', 'reserve']],
    'Gromberger Heide': [['2027-01-15', 'reserve'], ['2027-07-15', 'reserve']],
    'Kälberklamm und Hasenklamm': [['2027-01-15', 'reserve'], ['2027-07-15', 'reserve']],
    'přírodní rezervace Světlá': [['2027-01-15', 'reserve'], ['2027-07-15', 'reserve']],
    Kaisergebirge: [['2027-01-15', 'reserve'], ['2027-07-15', 'reserve']],
    Augstmatthorn: [['2027-01-15', 'paths'], ['2027-07-15', undefined]],
  };
  const isInside = ([outer]: number[][][], lng: number, lat: number) => {
    // Angles that the outline covers around the spot: a full turn inside, none outside
    let turn = 0;
    for (let i = 1; i < outer.length; i++) {
      const [a, b] = [outer[i - 1], outer[i]].map(([x, y]) => Math.atan2(y - lat, (x - lng) * 0.68));
      turn += ((b - a + 3 * Math.PI) % (2 * Math.PI)) - Math.PI;
    }
    return Math.abs(turn) > Math.PI;
  };

  it.each(rawZones.map((zone) => [zone.tags.name ?? zone.tags.protection_title, zone.polygons] as const))('%s', (name, polygons) => {
    const xs = polygons.flatMap(([outer]) => outer.map((p) => p[0]));
    const ys = polygons.flatMap(([outer]) => outer.map((p) => p[1]));
    const [w, e, s, n] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const spots = Array.from({ length: 900 }, (_, i) => [w + ((e - w) * ((i % 30) + 0.5)) / 30, s + ((n - s) * (Math.floor(i / 30) + 0.5)) / 30]);
    const inside = spots.map(([lng, lat]) => polygons.some((polygon) => isInside(polygon, lng, lat)));
    const all = zoneStore.zones.filter((z) => (z.name ?? '') === name);
    const own = new Set(all.filter((z) => z.polygons[0][0].some(([x, y]) => x >= w - 1e-4 && x <= e + 1e-4 && y >= s - 1e-4 && y <= n + 1e-4)));
    const drawn = spots.map(([lng, lat]) => zoneStore.zonesAt(lng, lat).filter((z) => own.has(z)));
    expect(inside.filter((v, i) => v === drawn[i].length > 0).length / spots.length).toBeGreaterThan(0.98);
    const zones = drawn[inside.findIndex((v, i) => v && drawn[i].length > 0)];
    for (const [day, rule] of RULES[name!]) expect(zones.find((zone) => isZoneActive(zone, day))?.rule, day).toBe(rule);
  });
});
