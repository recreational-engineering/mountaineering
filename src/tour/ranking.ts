import type { DemTileCache } from '../data/dem';
import type { SavedTour, SeasonMode, TourAttribute, TourChip, TourGroup, TourScore } from '../types';
import { dayLimits, startHours } from './day-window';
import { Pacer } from './pacer';
import { isOutAndBack, isSkiTour, scheduleTour, type TourSchedule } from './planner';
import {
  assessTourDanger,
  exposureOnTour,
  type ExposureOnTour,
  type RankingAvalanche,
  type TourDanger,
} from './tour-avalanche';
import { RULES } from './tour-rules';
import { analyseTourTerrain, type TourTerrain } from './tour-terrain';
import {
  atHour,
  loadTourWeather,
  tempAt,
  type RankingFiles,
  type RankingSurface,
  type TourWeather,
} from './tour-weather';

export interface TourDayInput {
  tour: SavedTour;
  /** Null where it is not known. The start is then not held back by the drive. */
  driveMinutes: number | null;
}

export interface RankedTour {
  tour: SavedTour;
  evaluation: TourScore;
}

export interface RankerDeps {
  files: RankingFiles;
  surface: RankingSurface;
  dem: Pick<DemTileCache, 'getTile'>;
  avalanche: RankingAvalanche;
}

/** Conditions from the start to the end of a tour. NaN where the forecast has nothing. */
export interface TourConditions {
  isSki: boolean;
  /** Null for summer hikes, where avalanches are not looked at. */
  avalanche: ExposureOnTour | null;
  precipMm: number;
  maxPrecipMmh: number;
  snowMm: number;
  topWindKmh: number;
  topCloudPct: number;
  hottestC: number;
  windChillC: number;
  thunder: 'none' | 'possible' | 'storm' | 'unknown';
  /** The most on the way. */
  pathSnowCm: number;
  startSnowCm: number;
  /** Climb up to enough snow to ski. Infinity where the whole tour has too little, 0 where nothing has to be carried. */
  carrySkisM: number;
  /** Mean where there is snow, 0 without any. */
  snowQuality: number;
  /** NaN where it snowed before the forecast starts, and nobody knows how much. */
  newSnowCm: number;
  warning: 'wind_loading' | 'rain_on_snow' | 'wet_snow' | 'fresh_snow' | null;
}

/** One reason for a score. */
interface Factor {
  weight: number;
  /** 0 to 1. */
  quality: number;
  /** Highest score it leaves. */
  cap: number;
  text: string | null;
  /** Shown when it takes nothing from the score. */
  goodText?: string | null;
  isAlwaysShown?: boolean;
}

const MAX_CHIPS = 3;
/** Points of the score that a condition has to take to be named. */
const NAMED_FROM = 5;
const WARNING_TEXT = {
  wind_loading: 'Wind-loaded slopes',
  rain_on_snow: 'Rain on snow',
  wet_snow: 'Wet snow',
  fresh_snow: 'New snow',
};
const GROUPS: Record<TourGroup, number> = { Rated: 0, 'No bulletin': 1, 'Too long today': 2, 'No forecast': 2 };

/** Straight line between full marks and none. Nothing known gives none. */
function quality(value: number, [best, worst]: number[]): number {
  return Number.isNaN(value) ? 0 : Math.min(1, Math.max(0, (worst - value) / (worst - best)));
}

/** The highest score that a value leaves. `sign` is -1 where low values are the bad ones. */
function capOf(value: number, steps: number[][], sign = 1): number {
  return steps.find(([from]) => sign * value >= sign * from)?.[1] ?? 100;
}

function exposureCap(exposure: number): number {
  const steps = RULES.cap.exposure;
  if (exposure < steps[0][0]) return 100;
  const i = Math.max(1, steps.findIndex(([from]) => exposure <= from));
  const [[from, high], [to, low]] = [steps[i - 1], steps[i]];
  return high - (high - low) * Math.min(1, (exposure - from) / (to - from));
}

const whole = (v: number) => (Math.round(v) + 0).toString().replace('-', '−');

function thunderFactor(c: TourConditions): Factor {
  // Hardly any in winter, so a gap says nothing there
  const thunder = c.avalanche && c.thunder === 'unknown' ? 'none' : c.thunder;
  const cap = { none: 100, possible: RULES.cap.thunderPossible, unknown: RULES.cap.thunderPossible, storm: RULES.cap.thunderstorm };
  const text = { none: null, possible: 'Thunder possible', unknown: 'Thunder not known', storm: 'Thunderstorms' };
  return { weight: 0, quality: 1, cap: cap[thunder], text: text[thunder] };
}

function skyFactor({ topCloudPct: pct }: TourConditions, weight: number): Factor {
  return {
    weight,
    quality: quality(pct, RULES.scale.cloudPct),
    cap: 100,
    text: pct >= 70 ? 'Cloudy' : `Clouds ${whole(pct)}%`,
    goodText: pct <= 25 ? 'Clear' : null,
  };
}

function windFactor({ topWindKmh: kmh }: TourConditions, weight: number, scale: number[], caps: number[][]): Factor {
  return {
    weight,
    quality: quality(kmh, scale),
    cap: capOf(kmh, caps),
    text: `Wind ${whole(kmh)} km/h`,
    goodText: kmh <= scale[0] ? 'Light wind' : null,
  };
}

function hikeFactors(c: TourConditions): Factor[] {
  const { scale, cap } = RULES;
  const weight = RULES.weight.hike;
  const heat = quality(c.hottestC, scale.heatC);
  const chill = quality(c.windChillC, scale.windChillC);
  return [
    {
      weight: weight.rain,
      quality: quality(c.precipMm, scale.hikeRainMm),
      cap: capOf(c.maxPrecipMmh, cap.hikeRainMmh),
      text: `${c.snowMm > c.precipMm / 2 ? 'Snowfall' : 'Rain'} ${c.precipMm < 1 ? '<1' : whole(c.precipMm)} mm`,
      goodText: c.precipMm < 0.2 ? 'Dry' : null,
    },
    windFactor(c, weight.wind, scale.hikeWindKmh, cap.hikeWindKmh),
    skyFactor(c, weight.sky),
    {
      weight: weight.temperature,
      quality: Math.min(heat, chill),
      cap: capOf(c.windChillC, cap.windChillC, -1),
      text: heat < chill ? `Hot, ${whole(c.hottestC)} °C` : `Feels ${whole(c.windChillC)} °C`,
    },
    {
      weight: weight.pathSnow,
      quality: quality(c.pathSnowCm, scale.pathSnowCm),
      cap: capOf(c.pathSnowCm, cap.pathSnowCm),
      text: Number.isNaN(c.pathSnowCm) ? 'Snow not known' : 'Snow on path',
    },
    thunderFactor(c),
  ];
}

function skiFactors(c: TourConditions): Factor[] {
  const { scale, cap } = RULES;
  const weight = RULES.weight.ski;
  return [
    {
      weight: weight.snowQuality,
      quality: quality(c.snowQuality, scale.snowQuality),
      cap: 100,
      text: c.snowQuality < 35 ? 'Old snow' : null,
      goodText: c.snowQuality >= 75 ? 'Fresh snow' : null,
    },
    {
      weight: weight.startSnow,
      quality: quality(c.startSnowCm, scale.startSnowCm),
      cap: capOf(c.carrySkisM, cap.carrySkisM),
      text:
        c.carrySkisM === Infinity
          ? 'Too little snow'
          : c.carrySkisM >= cap.carrySkisM[1][0]
            ? `Carry skis ${whole(c.carrySkisM / 10)}0 m`
            : 'Little snow at start',
    },
    windFactor(c, weight.wind, scale.skiWindKmh, cap.skiWindKmh),
    skyFactor(c, weight.sky),
    {
      weight: weight.rain,
      quality: quality(c.precipMm, scale.skiPrecipMm),
      cap: 100,
      text: c.snowMm > c.precipMm / 2 ? 'Snowfall' : `Rain ${whole(c.precipMm)} mm`,
    },
    {
      weight: weight.temperature,
      quality: quality(c.windChillC, scale.windChillC),
      cap: capOf(c.windChillC, cap.windChillC, -1),
      text: `Feels ${whole(c.windChillC)} °C`,
    },
    thunderFactor(c),
  ];
}

function avalancheFactors(c: TourConditions, a: ExposureOnTour): Factor[] {
  const { cap } = RULES;
  const caps = [a.hasBulletin ? exposureCap(a.exposure) : a.hasSteep ? cap.noBulletinSteep : cap.noBulletin];
  if (a.steepAtLevel >= 3) caps.push(cap.tooSteepForLevel);
  else if (a.steepAtLevel === 2) caps.push(cap.steepAtModerate);
  if (a.level >= 5) caps.push(cap.level5);
  else if (a.level === 4) caps.push(a.hasSteep ? cap.level4Steep : cap.level4);
  const level = a.hasBulletin ? `Level ${a.officialLevel}` : 'No bulletin';
  const heavy = c.newSnowCm >= RULES.snow.newSnowCm;
  const isSnowUnknown = Number.isNaN(c.newSnowCm);
  const isWarned = heavy || isSnowUnknown || c.warning !== null;
  return [
    {
      weight: RULES.weight.avalanche,
      quality: quality(a.exposure, RULES.scale.exposure),
      cap: Math.min(...caps),
      text: `${level}, ${a.steepest ?? 'below 30°'}`,
      isAlwaysShown: true,
    },
    {
      weight: 0,
      quality: 1,
      cap: isWarned ? cap.newSnowOrWarning : 100,
      text: heavy ? `${whole(c.newSnowCm)} cm new snow` : c.warning ? WARNING_TEXT[c.warning] : isSnowUnknown ? 'New snow, amount not known' : null,
    },
  ];
}

export function gradeOf(score: number): TourScore['grade'] {
  const { best, ok, weak } = RULES.grade;
  return score >= best ? 'Best fit' : score >= ok ? 'OK' : score >= weak ? 'Weak' : 'Poor';
}

function chipsOf(factors: Factor[]): TourChip[] {
  const total = factors.reduce((sum, f) => sum + f.weight, 0);
  const named = factors
    .map((f) => ({ ...f, takes: Math.max(100 - f.cap, (100 * f.weight * (1 - f.quality)) / total) }))
    .flatMap((f): Array<{ takes: number; isAlwaysShown: boolean; chip: TourChip }> => {
      const isAlwaysShown = f.isAlwaysShown ?? false;
      if (f.text && (f.takes >= NAMED_FROM || isAlwaysShown)) {
        const tone = f.cap <= 40 ? 'bad' : f.takes >= NAMED_FROM ? 'warn' : 'plain';
        return [{ takes: f.takes, isAlwaysShown, chip: { text: f.text, tone } }];
      }
      return f.goodText ? [{ takes: -1, isAlwaysShown, chip: { text: f.goodText, tone: 'good' } }] : [];
    })
    .sort((a, b) => b.takes - a.takes);
  const shown = named.slice(0, MAX_CHIPS);
  const missing = named.slice(MAX_CHIPS).find((n) => n.isAlwaysShown);
  if (missing) shown[MAX_CHIPS - 1] = missing;
  return shown.map((n) => n.chip);
}

/** Score of a tour from its conditions. Worse conditions never give a higher one. */
export function rateConditions(c: TourConditions): { score: number; chips: TourChip[] } {
  const factors = [
    ...(c.avalanche ? avalancheFactors(c, c.avalanche) : []),
    ...(c.isSki ? skiFactors(c) : hikeFactors(c)),
  ];
  const total = factors.reduce((sum, f) => sum + f.weight, 0);
  const sum = factors.reduce((s, f) => s + f.weight * f.quality, 0);
  const score = Math.round(Math.min((100 * sum) / total, ...factors.map((f) => f.cap)));
  return { score, chips: chipsOf(factors) };
}

/** Wind chill in the formula of the weather services. */
export function windChill(tempC: number, kmh: number): number {
  if (tempC > 10 || kmh < 4.8) return tempC;
  const v = kmh ** 0.16;
  return Math.min(tempC, 13.12 + 0.6215 * tempC - 11.37 * v + 0.3965 * tempC * v);
}

/** Everything about a tour on a day that does not depend on when it starts. */
interface TourDay {
  terrain: TourTerrain;
  schedule: TourSchedule;
  weather: TourWeather;
  danger: TourDanger | null;
  isSki: boolean;
}

function conditionsAt(day: TourDay, startHour: number): TourConditions {
  const { terrain, schedule, weather, danger, isSki } = day;
  const { points, stationOf, topIndex } = terrain;
  const topM = points[topIndex].elevation;
  const hourAt = (minute: number) => Math.min(24, startHour + minute / 60);
  const c: TourConditions = {
    isSki,
    avalanche: danger && exposureOnTour(danger, terrain, (i) => hourAt(schedule.lastPassMin[i]) >= 12),
    precipMm: 0,
    maxPrecipMmh: 0,
    snowMm: 0,
    topWindKmh: 0,
    topCloudPct: 0,
    hottestC: -Infinity,
    windChillC: Infinity,
    thunder: 'none',
    pathSnowCm: 0,
    startSnowCm: atHour(weather.stations[0].depthCm, startHour),
    carrySkisM: 0,
    snowQuality: 0,
    newSnowCm: 0,
    warning: null,
  };
  // Math.max and Math.min keep NaN, so a gap in the forecast stays visible
  let cloudSteps = 0;
  let snowSteps = 0;
  const { thunder } = RULES;
  const top = weather.stations[stationOf[topIndex]];
  schedule.steps.forEach(({ minute, index, isBeforeTop }, k) => {
    const hour = hourAt(minute);
    const s = weather.stations[stationOf[index]];
    const hours = ((schedule.steps[k + 1]?.minute ?? minute) - minute) / 60;
    const mmh = atHour(s.precipMmh, hour);
    c.precipMm += mmh * hours;
    c.snowMm += atHour(s.snowMmh, hour) * hours;
    c.maxPrecipMmh = Math.max(c.maxPrecipMmh, mmh);
    c.pathSnowCm = Math.max(c.pathSnowCm, atHour(s.depthCm, hour));
    if (isBeforeTop) c.hottestC = Math.max(c.hottestC, tempAt(s, points[index].elevation, hour));
    if (points[index].elevation >= topM - RULES.way.topZoneM) {
      const kmh = atHour(weather.topWindKmh, hour);
      c.topWindKmh = Math.max(c.topWindKmh, kmh);
      c.windChillC = Math.min(c.windChillC, windChill(tempAt(top, topM, hour), kmh));
      c.topCloudPct += atHour(top.cloudPct, hour);
      cloudSteps++;
    }
    const lightning = atHour(s.lightning, hour);
    if (Number.isNaN(lightning)) {
      if (c.thunder === 'none') c.thunder = 'unknown';
    } else if (lightning >= thunder.share) {
      if (mmh >= thunder.rainMmh) c.thunder = 'storm';
      else if (hour >= thunder.dryFromHour && c.thunder !== 'storm') c.thunder = 'possible';
    }
    const score = atHour(s.quality, hour);
    if (score > 0) {
      c.snowQuality += score;
      snowSteps++;
    }
    c.newSnowCm = Math.max(c.newSnowCm, atHour(s.newSnowCm, hour));
  });
  c.topCloudPct /= cloudSteps;
  c.snowQuality /= Math.max(1, snowSteps);

  if (c.startSnowCm < RULES.snow.carryBelowCm) {
    const at = points.findIndex(
      (_, i) => i <= topIndex && atHour(weather.stations[stationOf[i]].depthCm, startHour) >= RULES.snow.skiFromCm
    );
    c.carrySkisM = at < 0 ? Infinity : Math.max(0, points[at].elevation - points[0].elevation);
  }
  const lastHour = Math.min(24, Math.ceil(hourAt(schedule.totalMin)));
  for (const { warnings } of weather.stations) {
    for (let h = Math.floor(startHour); h <= lastHour; h++) c.warning ??= warnings[h] ?? null;
  }
  return c;
}

/** Whether the forecast has all that the season needs. */
function isForecastKnown(c: TourConditions): boolean {
  const needed = [c.precipMm, c.topWindKmh, c.windChillC, c.hottestC, c.topCloudPct];
  if (c.isSki || c.avalanche) needed.push(c.pathSnowCm, c.startSnowCm);
  return needed.every((v) => !Number.isNaN(v));
}

const byRank = (a: RankedTour, b: RankedTour) =>
  GROUPS[a.evaluation.group] - GROUPS[b.evaluation.group] ||
  b.evaluation.score - a.evaluation.score ||
  a.tour.name.localeCompare(b.tour.name);

const known = (v: number | undefined) => (v !== undefined && Number.isFinite(v) ? v : undefined);

function evaluationOf(
  tour: SavedTour,
  group: TourGroup,
  durationMin: number,
  rated: { score: number; chips: TourChip[]; window: TourScore['window']; conditions: TourConditions; steepestDeg?: number } | null
): TourScore {
  const { cap } = RULES;
  const score = rated ? (group === 'Too long today' ? Math.min(cap.tooLong, rated.score) : rated.score) : 0;
  const isShort = group === 'Too long today' || group === 'No forecast';
  const chips = isShort
    ? [{ text: group, tone: 'plain' as const }, ...(rated?.chips ?? [])].slice(0, MAX_CHIPS)
    : (rated?.chips ?? []);
  const c = rated?.conditions;
  const a = c?.avalanche;
  const grade = gradeOf(score);
  return {
    tourId: tour.id,
    score,
    grade,
    group,
    chips,
    window: rated?.window ?? null,
    durationMin: Math.round(durationMin),
    metrics: c
      ? {
          windKmh: known(c.topWindKmh),
          cloudPct: known(c.topCloudPct),
          precipMm: known(c.precipMm),
          tempC: known(c.hottestC),
          windChillC: known(c.windChillC),
          snowDepthCm: known(c.isSki ? c.startSnowCm : c.pathSnowCm),
          snowQuality: known(c.snowQuality),
          newSnow24hCm: a ? known(c.newSnowCm) : undefined,
          carrySkisM: c.isSki ? known(c.carrySkisM) : undefined,
          dangerLevel: a?.hasBulletin ? a.officialLevel : undefined,
          slabsExposure: a?.hasBulletin ? a.exposure : undefined,
          steepestDeg: rated?.steepestDeg,
        }
      : {},
  };
}

/** Changes when a tour gets another line. */
function lineKey(tour: SavedTour): string {
  let hash = 0;
  for (const p of tour.waypoints) {
    for (const v of [p.lng * 1e5, p.lat * 1e5, p.elevation]) hash = (Math.imul(hash, 31) + Math.round(v)) | 0;
  }
  return `${tour.id}/${tour.waypoints.length}/${hash}`;
}

/** Keeps results by key. `isFinal` says whether one may be kept, the others are made again next time. */
class Kept<T> {
  private readonly held = new Map<string, Promise<T>>();

  constructor(private readonly limit: number, private readonly isFinal: (value: T) => boolean) {}

  get(key: string, make: () => Promise<T>): Promise<T> {
    const held = this.held.get(key);
    if (held) {
      this.held.delete(key);
      this.held.set(key, held);
      return held;
    }
    const made = make();
    this.held.set(key, made);
    const drop = () => {
      if (this.held.get(key) === made) this.held.delete(key);
    };
    made.then((value) => !this.isFinal(value) && drop(), drop);
    if (this.held.size > this.limit) this.held.delete(this.held.keys().next().value!);
    return made;
  }
}

/** Tours that load their data at the same time. */
const PARALLEL = 4;
const UPDATE_EVERY_MS = 300;

/** Ranks tours by the conditions on them on one day. */
export class TourRanker {
  private readonly pacer = new Pacer();
  private readonly terrains = new Kept<TourTerrain>(300, (t) => t.isComplete);
  private readonly weathers = new Kept<TourWeather>(600, (w) => w.isComplete);
  private readonly dangers = new Kept<TourDanger>(600, () => true);

  constructor(private readonly deps: RankerDeps) {}

  /**
   * Best tours first. Terrain, forecast and bulletins of earlier calls are used again, so another
   * filter or a day seen before takes no loading. Rejects with an AbortError once `signal` aborts.
   * `onUpdate` gets the tours that are done while others still load.
   */
  async rank(
    inputs: TourDayInput[],
    date: string,
    season: SeasonMode,
    signal?: AbortSignal,
    onUpdate?: (ranked: RankedTour[]) => void
  ): Promise<RankedTour[]> {
    const check = () => {
      if (signal?.aborted) throw new DOMException('Ranking aborted', 'AbortError');
    };
    check();
    const { files } = this.deps;
    const refreshed = files.refresh();
    // A forecast that is there already does not wait for the look after a newer one
    if (files.finestLevel(date) === null) await refreshed;

    const done: RankedTour[] = [];
    const sorted = () => [...done].sort(byRank);
    let next = 0;
    let updatedAt = performance.now();
    const work = async () => {
      while (next < inputs.length) {
        check();
        const input = inputs[next++];
        done.push(await this.evaluate(input, date, season));
        await this.pacer.rest();
        check();
        if (onUpdate && done.length < inputs.length && performance.now() - updatedAt >= UPDATE_EVERY_MS) {
          updatedAt = performance.now();
          onUpdate(sorted());
        }
      }
    };
    // Nothing loads any more once this has ended, also after an abort
    const ended = await Promise.allSettled(Array.from({ length: PARALLEL }, work));
    check();
    const failed = ended.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
    return sorted();
  }

  private async evaluate({ tour, driveMinutes }: TourDayInput, date: string, season: SeasonMode): Promise<RankedTour> {
    if (tour.waypoints.length < 2) {
      return { tour, evaluation: evaluationOf(tour, 'No forecast', 0, null) };
    }
    const { files, surface, dem, avalanche } = this.deps;
    const isSki = isSkiTour(tour, season);
    const withAvalanche = isSki || season === 'winter';
    const terrainKey = `${lineKey(tour)}/${withAvalanche}`;
    const terrain = await this.terrains.get(terrainKey, () => analyseTourTerrain(tour, withAvalanche, dem, this.pacer));
    const line = terrain.points.map(({ elevation }, i) => ({ lng: terrain.lng[i], lat: terrain.lat[i], elevation }));
    const schedule = scheduleTour(terrain.points, { isSki, isOutAndBack: isOutAndBack(line, tour.route) });
    const [weather, danger] = await Promise.all([
      this.weathers.get(`${terrainKey}/${date}/${files.getCreatedAt()}/${files.finestLevel(date)}`, () =>
        loadTourWeather(terrain, date, withAvalanche, files, surface, this.pacer)
      ),
      withAvalanche
        ? this.dangers.get(`${terrainKey}/${date}/${avalanche.getVersion()}`, () =>
            assessTourDanger(terrain, date, avalanche, this.pacer)
          )
        : null,
    ]);
    await this.pacer.rest();
    const day: TourDay = { terrain, schedule, weather, danger, isSki };

    const limits = dayLimits(date, tour.waypoints[0], driveMinutes ?? 0, season);
    const starts = startHours(limits, schedule.totalMin);
    const isTooLong = starts.length === 0;
    let best: { score: number; chips: TourChip[]; startHour: number; conditions: TourConditions } | null = null;
    for (const startHour of isTooLong ? [Math.min(24, limits.earliestStart)] : starts) {
      const conditions = conditionsAt(day, startHour);
      await this.pacer.rest();
      if (!isForecastKnown(conditions)) continue;
      const rated = rateConditions(conditions);
      if (!best || rated.score > best.score) best = { ...rated, startHour, conditions };
    }
    // Without terrain nobody knows how steep it is
    const isMissing = !best || !terrain.hasHeights || (withAvalanche && !terrain.hasSlopes);
    const group: TourGroup = isTooLong
      ? 'Too long today'
      : isMissing
        ? 'No forecast'
        : danger && !danger.hasBulletin
          ? 'No bulletin'
          : 'Rated';
    const rated = best && !isMissing && {
      ...best,
      window: isTooLong ? null : { startHour: best.startHour, endHour: best.startHour + schedule.totalMin / 60 },
      steepestDeg: danger ? Math.round(danger.steepestDeg) : undefined,
    };
    return {
      tour,
      evaluation: evaluationOf(tour, group, schedule.totalMin, rated || null),
    };
  }
}

/**
 * Filters tours by required attributes (AND semantics).
 * Returns all tours if `selected` is empty.
 */
export function filterToursByAttributes(
  tours: SavedTour[],
  selected: TourAttribute[]
): SavedTour[] {
  if (selected.length === 0) return tours.slice();
  return tours.filter((tour) =>
    selected.every((attr) => tour.attributes.includes(attr))
  );
}
