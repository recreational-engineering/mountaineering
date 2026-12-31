import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DemTile } from '../data/dem';
import { lngLatToTilePixel, metersPerPixelAtLat } from '../data/dem';
import { windTerrainFactor } from '../data/surface-tile';
import type { DaySampler, SurfaceField } from '../data/surface-weather';
import { dayLimits, startHours, sunHours } from '../tour/day-window';
import { Pacer } from '../tour/pacer';
import {
  gradeOf,
  rateConditions,
  TourRanker,
  windChill,
  type RankedTour,
  type RankerDeps,
  type TourConditions,
} from '../tour/ranking';
import type { ExposureOnTour } from '../tour/tour-avalanche';
import { analyseTourTerrain } from '../tour/tour-terrain';
import { loadTourWeather, tempAt } from '../tour/tour-weather';
import type { AvalancheRegionData, SavedTour, SeasonMode, SlabsRegionSummary, TourAttribute } from '../types';
import { forecastCheck, mean, PLACES, terrainAt } from './overlay-fixtures';
import { startSession } from './overlay-readings';

const DATE = '2035-02-10';
const SUMMER_DATE = '2035-07-10';

const NO_DANGER: ExposureOnTour = {
  exposure: 0,
  level: 1,
  steepAtLevel: 0,
  hasBulletin: true,
  hasSteep: false,
  steepest: null,
  officialLevel: 1,
};
const HIKE: TourConditions = {
  isSki: false,
  avalanche: null,
  precipMm: 0,
  maxPrecipMmh: 0,
  snowMm: 0,
  topWindKmh: 10,
  topCloudPct: 10,
  hottestC: 15,
  windChillC: 5,
  thunder: 'none',
  pathSnowCm: 0,
  startSnowCm: 0,
  carrySkisM: 0,
  snowQuality: 0,
  newSnowCm: 0,
  warning: null,
};
const SKI: TourConditions = {
  ...HIKE,
  isSki: true,
  avalanche: NO_DANGER,
  hottestC: -5,
  windChillC: 0,
  pathSnowCm: 150,
  startSnowCm: 60,
  snowQuality: 90,
};
const scoreOf = (base: TourConditions, change: Partial<TourConditions> = {}) => rateConditions({ ...base, ...change }).score;

describe('Score of a tour', () => {
  it('gives full marks to perfect days and names what is good', () => {
    expect(rateConditions(HIKE)).toEqual({
      score: 100,
      chips: ['Dry', 'Light wind', 'Clear'].map((text) => ({ text, tone: 'good' })),
    });
    expect(scoreOf(SKI)).toBeGreaterThan(95);
    expect(gradeOf(100)).toBe('Best fit');
  });

  it.each<[string, TourConditions, Partial<TourConditions>, number, string]>([
    ['heavy rain', HIKE, { precipMm: 4, maxPrecipMmh: 4 }, 40, 'Rain 4 mm'],
    ['strong wind', HIKE, { topWindKmh: 40 }, 55, 'Wind 40 km/h'],
    ['storm', HIKE, { topWindKmh: 60 }, 20, 'Wind 60 km/h'],
    ['snow on the path', HIKE, { pathSnowCm: 20 }, 45, 'Snow on path'],
    ['deep snow on the path', HIKE, { pathSnowCm: 50 }, 25, 'Snow on path'],
    ['thunderstorms', HIKE, { thunder: 'storm' }, 25, 'Thunderstorms'],
    ['possible thunder', HIKE, { thunder: 'possible' }, 60, 'Thunder possible'],
    ['deep cold', HIKE, { windChillC: -28 }, 25, 'Feels −28 °C'],
    ['strong wind on skis', SKI, { topWindKmh: 40 }, 59, 'Wind 40 km/h'],
    ['storm on skis', SKI, { topWindKmh: 60 }, 20, 'Wind 60 km/h'],
    ['a carry', SKI, { startSnowCm: 5, carrySkisM: 200 }, 59, 'Carry skis 200 m'],
    ['a long carry', SKI, { startSnowCm: 5, carrySkisM: 400 }, 30, 'Carry skis 400 m'],
    ['no snow', SKI, { startSnowCm: 0, carrySkisM: Infinity }, 30, 'Too little snow'],
    ['much new snow', SKI, { newSnowCm: 35 }, 59, '35 cm new snow'],
    ['an avalanche warning', SKI, { warning: 'wet_snow' }, 59, 'Wet snow'],
  ])('is limited by %s, which comes first', (_, base, change, cap, text) => {
    const { score, chips } = rateConditions({ ...base, ...change });
    expect(score).toBeLessThanOrEqual(cap);
    expect(chips[0].text).toBe(text);
    expect(chips[0].tone).not.toBe('good');
    expect(chips.length).toBeLessThanOrEqual(3);
  });

  it.each<[string, Partial<ExposureOnTour>, number]>([
    ['level 5', { level: 5 }, 5],
    ['level 4', { level: 4 }, 39],
    ['level 4 with steep ground', { level: 4, hasSteep: true, steepest: '32° N' }, 20],
    ['a slope too steep for the level', { level: 3, steepAtLevel: 3, hasSteep: true, steepest: '38° N' }, 35],
    ['high exposure', { level: 3, exposure: 0.65, hasSteep: true, steepest: '34° N' }, 39],
    ['a slope that asks for care at level 2', { level: 2, steepAtLevel: 2, hasSteep: true, steepest: '42° N' }, 59],
    ['raised exposure', { level: 2, exposure: 0.35, hasSteep: true, steepest: '34° N' }, 69],
    ['no bulletin', { hasBulletin: false, level: 0 }, 59],
    ['no bulletin and steep ground', { hasBulletin: false, level: 0, hasSteep: true, steepest: '34° N' }, 49],
  ])('is limited by %s', (_, change, cap) => {
    const { score, chips } = rateConditions({ ...SKI, avalanche: { ...NO_DANGER, ...change } });
    expect(score).toBeLessThanOrEqual(cap);
    expect(chips[0].text).toMatch(/^(Level \d|No bulletin), /);
  });

  it('never rises when one condition gets worse', () => {
    const worse: Array<[keyof TourConditions, number[]]> = [
      ['precipMm', [0, 0.5, 2, 5, 9, 20]],
      ['maxPrecipMmh', [0, 2, 4, 8]],
      ['topWindKmh', [0, 15, 25, 39, 40, 55, 60, 100]],
      ['topCloudPct', [0, 20, 50, 90, 100]],
      ['hottestC', [10, 22, 25, 30, 38]],
      ['windChillC', [5, 0, -10, -27, -28, -40]],
      ['carrySkisM', [0, 99, 100, 299, 300, Infinity]],
      ['newSnowCm', [0, 29, 30, 80]],
      ['snowQuality', [100, 60, 20, 0]],
      ['startSnowCm', [90, 40, 25, 10, 0]],
    ];
    for (const base of [HIKE, SKI, { ...HIKE, avalanche: NO_DANGER }]) {
      for (const [key, values] of worse) {
        const scores = values.map((v) => scoreOf(base, { [key]: v }));
        expect(scores, key).toEqual([...scores].sort((a, b) => b - a));
      }
    }
    const depths = [0, 5, 19, 20, 49, 50, 200].map((pathSnowCm) => scoreOf(HIKE, { pathSnowCm }));
    expect(depths).toEqual([...depths].sort((a, b) => b - a));
  });

  it('gives nothing for a value that is not known', () => {
    for (const key of ['precipMm', 'topWindKmh', 'topCloudPct', 'hottestC', 'pathSnowCm'] as const) {
      expect(scoreOf(HIKE, { [key]: NaN }), key).toBeLessThan(scoreOf(HIKE));
    }
    expect(rateConditions({ ...HIKE, pathSnowCm: NaN }).chips[0].text).toBe('Snow not known');
    expect(scoreOf(HIKE, { thunder: 'unknown' })).toBeLessThanOrEqual(60);
  });

  it('uses the wind chill of the weather services', () => {
    expect(windChill(-10, 30)).toBeCloseTo(-19.5, 0);
    expect(windChill(-10, 0)).toBe(-10);
  });
});

describe('Time on tour', () => {
  const munich = { lng: 11.5755, lat: 48.1374 };

  it('knows when the sun rises and sets in summer and winter time', () => {
    const summer = sunHours('2026-06-21', munich.lng, munich.lat);
    expect(summer.rise).toBeCloseTo(5 + 13 / 60, 1);
    expect(summer.set).toBeCloseTo(21 + 17 / 60, 1);
    const winter = sunHours('2026-12-21', munich.lng, munich.lat);
    expect(winter.rise).toBeCloseTo(8 + 1 / 60, 1);
    expect(winter.set).toBeCloseTo(16 + 22 / 60, 1);
  });

  it('starts after sunrise and the drive, and ends well before sunset', () => {
    const { rise, set } = sunHours(DATE, munich.lng, munich.lat);
    expect(dayLimits(DATE, munich, 0, 'winter')).toEqual({ earliestStart: rise, latestEnd: set - 2 });
    expect(dayLimits(DATE, munich, 240, 'winter').earliestStart).toBe(9.25);
    const july = dayLimits(SUMMER_DATE, munich, 120, 'summer');
    expect(july.earliestStart).toBe(7.25);
    expect(july.latestEnd).toBeCloseTo(sunHours(SUMMER_DATE, munich.lng, munich.lat).set - 1, 6);
  });

  it('does not start in the past', () => {
    const now = new Date(`${SUMMER_DATE}T10:00:00Z`);
    expect(dayLimits(SUMMER_DATE, munich, 60, 'summer', now).earliestStart).toBe(13.25);
    expect(dayLimits('2035-07-11', munich, 60, 'summer', now).earliestStart).toBe(6.25);
  });

  it('tries the earliest start and each full hour that leaves enough time', () => {
    expect(startHours({ earliestStart: 7.6, latestEnd: 15.5 }, 5 * 60)).toEqual([7.75, 8, 9, 10]);
    expect(startHours({ earliestStart: 7.6, latestEnd: 15.5 }, 8 * 60)).toEqual([]);
  });
});

/** Made-up mountains: height in metres by position, the same for every tile. */
type Ground = (lng: number, lat: number) => number;
function terrainOf(ground: Ground) {
  const getTile = vi.fn(async (z: number, x: number, y: number): Promise<DemTile> => {
    const size = 256;
    const n = 2 ** z * size;
    const elevations = new Float32Array(size * size);
    for (let py = 0; py < size; py++) {
      const m = Math.PI * (1 - (2 * (y * size + py + 0.5)) / n);
      const lat = (Math.atan(Math.sinh(m)) * 180) / Math.PI;
      for (let px = 0; px < size; px++) elevations[py * size + px] = ground(((x * size + px + 0.5) / n) * 360 - 180, lat);
    }
    return { z, x, y, size, elevations };
  });
  return { getTile };
}
const LAT = 47;
const LNG = 11;
const M_PER_DEG = 111_195;
/** Rises towards the south at an angle, so the slope faces north. */
const facingNorth = (deg: number): Ground => (_, lat) => 1500 + (LAT - lat) * M_PER_DEG * Math.tan((deg * Math.PI) / 180);

function tourUp(name: string, ground: Ground, lengthM = 1500, attributes: TourAttribute[] = ['ski']): SavedTour {
  const waypoints = Array.from({ length: 21 }, (_, i) => {
    const lat = LAT - ((i / 20) * lengthM) / M_PER_DEG;
    return { id: `${i}`, lng: LNG, lat, elevation: ground(LNG, lat), slopeDeg: 0 };
  });
  return { id: name, name, attributes, waypoints, createdAt: 0 };
}

type Weather = Partial<Record<SurfaceField, number | ((hour: number, lat: number) => number)>>;
const GOOD_WINTER: Weather = {
  temp: 5, wind: 10, precip: 0, cloud: 10, snow: 0, lightning: 0, 'snow-height': 120, 'snow-quality': 85,
};
const GOOD_SUMMER: Weather = { ...GOOD_WINTER, temp: 25, 'snow-height': 0, 'snow-quality': 0 };

interface World {
  weather?: Weather;
  level?: number;
  bulletinDate?: string;
  noForecast?: boolean;
  ground?: Ground;
}
function world({ weather = GOOD_WINTER, level = 1, bulletinDate = DATE, noForecast = false, ground = facingNorth(15) }: World = {}) {
  const bulletin = {
    regionId: 'R', regionName: 'R', maxLevel: level, numericDL: level, criticalElevationM: 1000,
    elevationDirection: 'above', bulletinDate,
  } as AvalancheRegionData;
  const ring = [[10, 46], [12, 46], [12, 48], [10, 48], [10, 46]];
  const region: SlabsRegionSummary = {
    id: 'R', regionName: 'R', bbox: [10, 46, 12, 48], centroid: [11, 47], rings: [ring], numericDL: level,
    criticalElevationM: 1000, elevationDirection: 'above', criticalAspectsMask: 255,
  };
  const deps = {
    files: {
      refresh: vi.fn(async () => {}),
      finestLevel: () => (noForecast ? null : 7),
      loadTiles: vi.fn(async () => true),
      getCreatedAt: () => 'now',
    },
    surface: {
      daySampler: vi.fn((field: SurfaceField): DaySampler => ({
        values: (_, lat) => {
          const v = weather[field] ?? NaN;
          return Float32Array.from({ length: 25 }, (_, h) => (typeof v === 'function' ? v(h, lat) : v));
        },
        level: () => (noForecast ? 0 : 7),
        windFrom: () => new Float32Array(50).fill(1),
      })),
    },
    dem: terrainOf(ground),
    avalanche: {
      getAllBulletins: () => [bulletin],
      getSlabsRegionSummaries: () => (level > 0 ? [region] : []),
      lookupAtPoint: () => bulletin,
      getVersion: () => 1,
    },
  } satisfies RankerDeps;
  return { deps, ranker: new TourRanker(deps) };
}
async function rankOne(w: World, tour: SavedTour, season: SeasonMode = 'winter', driveMinutes: number | null = 60) {
  const date = season === 'winter' ? DATE : SUMMER_DATE;
  return (await world(w).ranker.rank([{ tour, driveMinutes }], date, season))[0].evaluation;
}
const texts = (e: RankedTour['evaluation']) => e.chips.map((c) => c.text);

describe('Ranking of tours for a day', () => {
  const flat = facingNorth(12);
  const steep = facingNorth(37);

  it('rates a gentle ski tour in good conditions as a best fit, within the daylight', async () => {
    const e = await rankOne({ ground: flat }, tourUp('flat', flat));
    expect(e).toMatchObject({ group: 'Rated', grade: 'Best fit' });
    expect(texts(e)).toContain('Level 1, below 30°');
    expect(e.window!.endHour - e.window!.startHour).toBeCloseTo(e.durationMin / 60, 1);
    expect(e.window!.startHour).toBeGreaterThanOrEqual(sunHours(DATE, LNG, LAT).rise);
    expect(e.window!.endHour).toBeLessThanOrEqual(sunHours(DATE, LNG, LAT).set - 2);
  });

  it('does not rate a line whose heights nobody knows', async () => {
    const w = world({ weather: GOOD_SUMMER });
    w.deps.dem.getTile.mockRejectedValue(new Error('offline'));
    const tour = tourUp('flat', flat, 1500, ['hike']);
    tour.waypoints.forEach((p) => (p.elevation = 0));
    const [{ evaluation }] = await w.ranker.rank([{ tour, driveMinutes: 60 }], SUMMER_DATE, 'summer');
    expect(evaluation.group).toBe('No forecast');
  });

  it('says so when it snowed before the forecast starts, and rates it like much new snow', async () => {
    const w = world({ ground: flat, weather: { ...GOOD_WINTER, 'snow-quality': 95 } });
    const known = (await w.ranker.rank([{ tour: tourUp('flat', flat), driveMinutes: 60 }], DATE, 'winter'))[0].evaluation;
    expect(known.score).toBeGreaterThan(70);
    const today = world({ ground: flat, weather: { ...GOOD_WINTER, 'snow-quality': 95 } });
    const files = { ...today.deps.files, finestLevel: (date: string) => (date < DATE ? null : 7) };
    const ranker = new TourRanker({ ...today.deps, files });
    const e = (await ranker.rank([{ tour: tourUp('flat', flat), driveMinutes: 60 }], DATE, 'winter'))[0].evaluation;
    expect(e.score).toBeLessThanOrEqual(59);
    expect(texts(e)).toContain('New snow, amount not known');
    expect(e.metrics.newSnow24hCm).toBeUndefined();
  });

  it('puts a steep tour far below a gentle one at danger level 3', async () => {
    const a = await rankOne({ ground: flat, level: 3 }, tourUp('flat', flat, 1000));
    const b = await rankOne({ ground: steep, level: 3 }, tourUp('steep', steep, 1000));
    expect(a.score).toBeGreaterThan(b.score + 30);
    expect(b.score).toBeLessThanOrEqual(35);
    expect(b.chips[0]).toEqual({ text: 'Level 3, 37° N', tone: 'bad' });
    expect(b.metrics).toMatchObject({ dangerLevel: 3, steepestDeg: 37 });
  });

  it('never gives a higher score for a higher danger level', async () => {
    for (const deg of [12, 27, 32, 37, 42]) {
      const ground = facingNorth(deg);
      const scores: number[] = [];
      for (const level of [1, 1.33, 2, 2.67, 3, 3.33, 4, 5]) {
        scores.push((await rankOne({ ground, level }, tourUp('t', ground, 900))).score);
      }
      expect(scores, `${deg}°`).toEqual([...scores].sort((a, b) => b - a));
      expect(scores.at(-1)).toBeLessThanOrEqual(5);
    }
  });

  it('looks at slopes above a flat path', async () => {
    // A flat valley floor with a face rising 60 m beside the path
    const face: Ground = (lng) => 1500 + Math.max(0, (lng - LNG) * M_PER_DEG * Math.cos((LAT * Math.PI) / 180) - 60) * Math.tan((40 * Math.PI) / 180);
    const e = await rankOne({ ground: face, level: 3 }, tourUp('valley', face, 1500));
    expect(texts(e)[0]).toMatch(/^Level 3, 40° W above$/);
    expect(e.score).toBeLessThanOrEqual(69);
    // Milder than on such a slope itself
    const on = facingNorth(40);
    const itself = await rankOne({ ground: on, level: 3 }, tourUp('on', on, 1000));
    expect(e.metrics.slabsExposure).toBeLessThan(itself.metrics.slabsExposure!);
  });

  it.each([
    ['of another day', { bulletinDate: '2035-02-09' }],
    ['without a rating', { level: 0 }],
  ])('never lists a tour with a bulletin %s above a rated one', async (_, change) => {
    const good = tourUp('good', flat);
    const poor = tourUp('poor', flat);
    const rated = await rankOne({ ground: flat, level: 4, weather: { ...GOOD_WINTER, wind: 70 } }, poor);
    const open = await rankOne({ ground: flat, ...change }, good);
    expect(open).toMatchObject({ group: 'No bulletin' });
    expect(open.score).toBeLessThanOrEqual(59);
    expect(open.metrics.dangerLevel).toBeUndefined();
    expect(open.metrics.slabsExposure).toBeUndefined();
    expect(texts(open)[0]).toBe('No bulletin, below 30°');
    expect(rated.group).toBe('Rated');

    // Both in one list: only the second has a bulletin
    const { deps } = world({ ground: flat, level: 4 });
    const none = world({ ground: flat, ...change }).deps.avalanche.lookupAtPoint();
    const some = deps.avalanche.lookupAtPoint();
    const west = { ...good, waypoints: good.waypoints.map((p) => ({ ...p, lng: 10.5 })) };
    const lookupAtPoint = (lng: number) => (lng < 10.8 ? none : some);
    const list = await new TourRanker({ ...deps, avalanche: { ...deps.avalanche, lookupAtPoint } }).rank(
      [west, poor].map((tour) => ({ tour, driveMinutes: 0 })), DATE, 'winter'
    );
    expect(list.map((r) => r.tour.name)).toEqual(['poor', 'good']);
    expect(list[1].evaluation.score).toBeGreaterThan(list[0].evaluation.score);
  });

  it('orders tours without a bulletin by their terrain', async () => {
    // Gentle in the west, steep in the east
    const ground: Ground = (lng, lat) => (lng < 10.8 ? flat : steep)(lng, lat);
    const { ranker } = world({ ground, level: 0 });
    const tours = [['steep', LNG], ['flat', 10.5]].map(([name, lng]) => {
      const t = tourUp(name as string, ground, 1000);
      return { ...t, waypoints: t.waypoints.map((p) => ({ ...p, lng: lng as number, elevation: ground(lng as number, p.lat) })) };
    });
    const list = await ranker.rank(tours.map((tour) => ({ tour, driveMinutes: 0 })), DATE, 'winter');
    expect(list.map((r) => r.tour.name)).toEqual(['flat', 'steep']);
    expect(list.every((r) => r.evaluation.group === 'No bulletin')).toBe(true);
  });

  it.each<[SurfaceField, SeasonMode]>([
    ['precip', 'summer'], ['wind', 'summer'], ['temp', 'summer'], ['cloud', 'summer'],
    ['precip', 'winter'], ['wind', 'winter'], ['snow-height', 'winter'],
  ])('has no rating without %s in %s', async (field, season) => {
    const weather = { ...(season === 'winter' ? GOOD_WINTER : GOOD_SUMMER), [field]: NaN };
    const tour = tourUp('t', flat, 1500, [season === 'winter' ? 'ski' : 'hike']);
    const e = await rankOne({ ground: flat, weather }, tour, season);
    expect(e).toMatchObject({ group: 'No forecast', grade: 'Poor', window: null });
    expect(e.score).toBeLessThanOrEqual(39);
    expect(e.chips.some((c) => c.tone === 'good')).toBe(false);
  });

  it('has no rating without forecast files, terrain or a line', async () => {
    const tour = tourUp('t', flat);
    expect((await rankOne({ noForecast: true }, tour)).group).toBe('No forecast');
    expect((await rankOne({}, { ...tour, waypoints: tour.waypoints.slice(0, 1) })).group).toBe('No forecast');
    const { deps } = world();
    const getTile = async () => Promise.reject(new Error('offline'));
    const ranked = await new TourRanker({ ...deps, dem: { getTile } }).rank([{ tour, driveMinutes: 0 }], DATE, 'winter');
    expect(ranked[0].evaluation).toMatchObject({ group: 'No forecast', score: 0 });
  });

  it('lists tours that do not fit into the day last', async () => {
    const long = tourUp('long', flat, 9000);
    const { ranker } = world({ ground: flat, level: 4 });
    const list = await ranker.rank(
      [{ tour: long, driveMinutes: 180 }, { tour: tourUp('short', flat), driveMinutes: 180 }], DATE, 'winter'
    );
    expect(list.map((r) => r.tour.name)).toEqual(['short', 'long']);
    expect(list[1].evaluation).toMatchObject({ group: 'Too long today', window: null });
    expect(texts(list[1].evaluation)[0]).toBe('Too long today');
  });

  it('starts when the weather is best, and the drive only moves the earliest start', async () => {
    const weather: Weather = { ...GOOD_SUMMER, precip: (h) => (h >= 13 ? 3 : 0) };
    const tour = tourUp('t', flat, 3000, ['hike']);
    const near = await rankOne({ ground: flat, weather }, tour, 'summer', 0);
    expect(near.window!.startHour).toBeLessThan(6);
    expect(texts(near)).toContain('Dry');
    const later = await rankOne({ ground: flat, weather: { ...weather, precip: (h) => (h <= 9 ? 3 : 0) } }, tour, 'summer', 0);
    expect(later.window!.startHour).toBeGreaterThanOrEqual(9);
    const far = await rankOne({ ground: flat, weather: GOOD_SUMMER }, tour, 'summer', 300);
    expect(far.window!.startHour).toBe(10.25);
    expect(far.score).toBe((await rankOne({ ground: flat, weather: GOOD_SUMMER }, tour, 'summer', 0)).score);
  });

  it('adds up the climb with the skis on the back', async () => {
    const ground = facingNorth(20);
    // Snow from 600 m along the way, which is about 215 m higher
    const weather: Weather = { ...GOOD_WINTER, 'snow-height': (_, lat) => (lat < LAT - 590 / M_PER_DEG ? 80 : 5) };
    const e = await rankOne({ ground, weather }, tourUp('t', ground));
    // Snow is read at places 500 m apart
    expect(e.metrics.carrySkisM).toBeGreaterThan(120);
    expect(e.metrics.carrySkisM).toBeLessThan(300);
    expect(e.score).toBeLessThanOrEqual(59);
    expect(texts(e)[0]).toMatch(/^Carry skis \d+0 m$/);
  });

  it('rates winter hikes like hikes, and with the avalanche danger', async () => {
    const e = await rankOne({ ground: steep, level: 4 }, tourUp('hike', steep, 700, ['hike']));
    expect(e.score).toBeLessThanOrEqual(20);
    expect(texts(e)).toContain('Snow on path');
    const summer = await rankOne({ ground: steep, level: 4, weather: GOOD_SUMMER }, tourUp('hike', steep, 700, ['hike']), 'summer');
    expect(summer.grade).toBe('Best fit');
    expect(summer.metrics.dangerLevel).toBeUndefined();
  });

  it('counts new snow of the day before', async () => {
    const weather: Weather = { ...GOOD_WINTER, snow: 3, precip: 0.1 };
    const e = await rankOne({ ground: flat, weather }, tourUp('t', flat));
    // 24 hours with 3 mm of water, 0.7 cm each
    expect(e.metrics.newSnow24hCm).toBeCloseTo(24 * 3 * 0.7, 1);
    expect(e.score).toBeLessThanOrEqual(59);
  });

  it('uses terrain and forecast again for the next ranking', async () => {
    const { ranker, deps } = world({ ground: flat });
    const inputs = [{ tour: tourUp('t', flat), driveMinutes: 0 }];
    const first = await ranker.rank(inputs, DATE, 'winter');
    const tiles = deps.dem.getTile.mock.calls.length;
    const loads = deps.files.loadTiles.mock.calls.length;
    expect(await ranker.rank(inputs, DATE, 'winter')).toEqual(first);
    expect(deps.dem.getTile.mock.calls.length).toBe(tiles);
    expect(deps.files.loadTiles.mock.calls.length).toBe(loads);
    // Another line under the same id is a new tour
    await ranker.rank([{ tour: { ...tourUp('t', flat, 900) }, driveMinutes: 0 }], DATE, 'winter');
    expect(deps.files.loadTiles.mock.calls.length).toBeGreaterThan(loads);
  });

  it('stops when it is no longer wanted', async () => {
    const stop = new AbortController();
    const ranking = world().ranker.rank([{ tour: tourUp('t', flat), driveMinutes: 0 }], DATE, 'winter', stop.signal);
    stop.abort();
    await expect(ranking).rejects.toMatchObject({ name: 'AbortError' });
  });
});

/** The same comparison with the model cells as for the overlays, with what the ranking reads. */
describe.each(PLACES)('Raw data of a tour to $name', (place) => {
  const { date } = forecastCheck;
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse(forecastCheck.index.createdAt) + 60_000, toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  // Inside the recorded square of terrain
  const start = { lng: place.lng, lat: place.lat + 0.0035 };
  const tour: SavedTour = {
    id: place.name,
    name: place.name,
    attributes: ['ski'],
    createdAt: 0,
    waypoints: [start, place].map((p, i) => ({ id: `${i}`, lng: p.lng, lat: p.lat, elevation: 0, slopeDeg: 0 })),
    route: { isOutAndBack: true } as SavedTour['route'],
  };
  const within = (value: number, raw: number[], tolerance: number, what: string) => {
    expect(value, what).toBeGreaterThanOrEqual(Math.min(...raw) - tolerance);
    expect(value, what).toBeLessThanOrEqual(Math.max(...raw) + tolerance);
  };
  const dem = { getTile: terrainAt(place.name) };

  it('is what the ranking reads', async () => {
    const session = await startSession();
    await session.files.refresh();
    const terrain = await analyseTourTerrain(tour, true, dem, new Pacer());
    expect(terrain.hasSlopes).toBe(true);
    const weather = await loadTourWeather(terrain, date, true, session.files, session.surface, new Pacer());
    const last = terrain.points.length - 1;
    const at = weather.stations[terrain.stationOf[last]];
    const { px, py, x, y } = lngLatToTilePixel(place.lng, place.lat, 13, 512);
    const groundM = (await dem.getTile(13, x, y)).elevations[py * 512 + px];
    expect(terrain.points[last].elevation).toBeCloseTo(groundM, 0);
    expect(terrain.topRelief!.metersPerPixel).toBeCloseTo(150, -1);
    expect(metersPerPixelAtLat(place.lat, 13, 512)).toBeLessThan(8);

    for (const { hour, cells } of place.checks) {
      const temps = cells.filter((c) => c.height !== null).map((c) => c.temp + 0.0065 * (c.height! - groundM));
      within(tempAt(at, groundM, hour), temps, 0.7, 'temperature');
      const speeds = cells.map((c) => Math.hypot(c.u, c.v));
      const together = Math.hypot(mean(cells.map((c) => c.u)), mean(cells.map((c) => c.v)));
      within(at.windKmh[hour], [...speeds, together].map((v) => v * 3.6), 1.5, 'wind');
      within(at.precipMmh[hour], cells.map((c) => c.water), 0.1, 'precipitation');
      within(at.cloudPct[hour], cells.map((c) => c.cloud), 1, 'cloud');
      within(at.lightning[hour], cells.map((c) => Number(c.cape >= 800)), 0.01, 'lightning');
      const cm = cells.map((c) => c.depth * 100);
      within(at.depthCm[hour], cm, 1 + Math.max(...cm) * 0.02, 'snow height');
      // The shown wind at the top is the one that a pin there shows
      if (terrain.topIndex === last) {
        const from = session.surface.sampleWindFromDeg(place.lng, place.lat, `${date}T${String(hour).padStart(2, '0')}:00`)!;
        const factor = windTerrainFactor(terrain.topRelief!, 0, 0, from);
        expect(weather.topWindKmh[hour] / factor).toBeCloseTo(at.windKmh[hour], 1);
      }
    }
  });

  it('ranks the tour with it', async () => {
    const session = await startSession();
    await session.avalanche.load(date);
    const ranker = new TourRanker({ ...session, dem });
    const [{ evaluation: e }] = await ranker.rank([{ tour, driveMinutes: 90 }], date, 'winter');
    expect(['Rated', 'No bulletin']).toContain(e.group);
    // The snow at the start is what the snow layer shows there at that hour
    const { startHour } = e.window!;
    const clock = `${String(Math.floor(startHour)).padStart(2, '0')}:${String((startHour % 1) * 60).padStart(2, '0')}`;
    const shown = session.surface.sample('snow-height', start.lng, start.lat, `${date}T${clock}`)!.value;
    expect(e.metrics.snowDepthCm).toBeCloseTo(shown, 1);
    if (e.group === 'Rated') {
      // A border may cross the tour
      const levels = [start, place].map((p) => session.avalanche.lookupAtPoint(p.lng, p.lat)!.maxLevel);
      expect(levels).toContain(e.metrics.dangerLevel);
    }
  });
});
