import { tilesIn, type ForecastFiles } from '../data/forecast-files';
import { computeAvalancheWarningFlags } from '../data/slabs';
import { windTerrainFactor } from '../data/surface-tile';
import {
  DAY_STEPS,
  LAPSE_C_PER_M,
  SNOW_CM_PER_MM,
  type DaySampler,
  type SurfaceField,
  type SurfaceWeatherStore,
} from '../data/surface-weather';
import { aspectDegToCardinal } from '../data/dem';
import type { WarningFlag } from '../types';
import type { Pacer } from './pacer';
import { RULES } from './tour-rules';
import type { TourTerrain } from './tour-terrain';

export type RankingFiles = Pick<ForecastFiles, 'refresh' | 'finestLevel' | 'loadTiles' | 'getCreatedAt'>;
export type RankingSurface = Pick<SurfaceWeatherStore, 'daySampler'>;

/** The day before only tells how much new snow there is, points about 3.5 km apart are enough. */
const NEW_SNOW_LEVEL = 5;

/** Each hour of the day at one place, NaN where nothing is known. */
export interface StationWeather {
  /** Reduced to sea level. */
  seaLevelTempC: Float32Array;
  windKmh: Float32Array;
  precipMmh: Float32Array;
  cloudPct: Float32Array;
  snowMmh: Float32Array;
  lightning: Float32Array;
  depthCm: Float32Array;
  quality: Float32Array;
  /** Within the 24 hours before. Without a forecast for the day before only since midnight. */
  newSnowCm: Float32Array;
  /** Serious avalanche warnings on the steepest slope close by. */
  warnings: Array<WarningFlag['code'] | null>;
}

export interface TourWeather {
  stations: StationWeather[];
  /** Wind at the top with the effect of the terrain, as the map shows it. */
  topWindKmh: Float32Array;
  /** False while files are missing that may still arrive. */
  isComplete: boolean;
}

/** Temperature at a height. */
export const tempAt = (s: StationWeather, elevationM: number, hour: number): number =>
  atHour(s.seaLevelTempC, hour) - LAPSE_C_PER_M * elevationM;

/** Blends two hours of a day. */
export function atHour(day: Float32Array, hour: number): number {
  const h = Math.min(DAY_STEPS - 1, Math.floor(hour));
  const t = hour - h;
  return t <= 0 || h === DAY_STEPS - 1 ? day[h] : day[h] * (1 - t) + day[h + 1] * t;
}

const dayBefore = (date: string) => new Date(Date.parse(`${date}T00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/** Wind and heat that load or weaken the slopes, as flagged at a pin. */
function warningAt(s: Omit<StationWeather, 'warnings'>, fromDeg: number, h: number, terrain: TourTerrain, station: number) {
  let steepest: { deg: number; aspectDeg: number; elevationM: number } | null = null;
  for (const { index, near, above } of terrain.steep) {
    if (terrain.stationOf[index] !== station) continue;
    for (const slope of [near, above]) {
      if (slope && slope.deg >= RULES.avalanche.steepDeg && (!steepest || slope.deg > steepest.deg)) steepest = slope;
    }
  }
  if (!steepest) return null;
  const { deg, aspectDeg, elevationM } = steepest;
  const temperatureC = s.seaLevelTempC[h] - LAPSE_C_PER_M * elevationM;
  const flags = computeAvalancheWarningFlags(
    {
      freshSnow24hCm: 0,
      windSpeedKmh: s.windKmh[h],
      windGustsKmh: s.windKmh[h],
      windDirectionDeg: fromDeg,
      rainMm: s.precipMmh[h] - s.snowMmh[h],
      snowDepthCm: s.depthCm[h],
      temperatureC,
      freezingLevelM: elevationM + temperatureC / LAPSE_C_PER_M,
    },
    { lng: 0, lat: 0, elevation: elevationM, slopeDeg: deg, aspectDeg, aspectCardinal: aspectDegToCardinal(aspectDeg) },
    null
  );
  return flags.find((f) => f.severity === 'high')?.code ?? null;
}

/** Loads the finest forecast around a tour and reads it at its stations. */
export async function loadTourWeather(
  terrain: TourTerrain,
  date: string,
  withNewSnow: boolean,
  files: RankingFiles,
  surface: RankingSurface,
  pacer: Pacer
): Promise<TourWeather> {
  const { lng, lat } = terrain;
  const bbox: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < lng.length; i++) {
    bbox[0] = Math.min(bbox[0], lng[i]);
    bbox[1] = Math.min(bbox[1], lat[i]);
    bbox[2] = Math.max(bbox[2], lng[i]);
    bbox[3] = Math.max(bbox[3], lat[i]);
  }
  const finest = files.finestLevel(date);
  const before = dayBefore(date);
  const finestBefore = withNewSnow ? files.finestLevel(before) : null;
  const ids = finest === null ? [] : tilesIn(bbox, date, finest);
  if (finestBefore !== null) ids.push(...tilesIn(bbox, before, Math.min(NEW_SNOW_LEVEL, finestBefore)));
  let isComplete = finest !== null && (await files.loadTiles(ids));
  await pacer.rest();
  // The map may have dropped tiles during the pause. With all of them there this takes no time.
  if (finest !== null) isComplete = await files.loadTiles(ids);

  const samplers = new Map<string, DaySampler>();
  const read = (field: SurfaceField, place: number, day = date): Float32Array => {
    const key = `${field}/${day}`;
    let sampler = samplers.get(key);
    if (!sampler) samplers.set(key, (sampler = surface.daySampler(field, day)));
    // The grid of the whole Alps counts as level 0
    if (sampler.level(lng[place], lat[place]) < RULES.minForecastLevel) return new Float32Array(DAY_STEPS).fill(NaN);
    return sampler.values(lng[place], lat[place]);
  };
  const windFrom = (place: number) => {
    const parts = samplers.get(`wind/${date}`)!.windFrom(lng[place], lat[place]);
    return (h: number) => ((Math.atan2(parts[h * 2], parts[h * 2 + 1]) * 180) / Math.PI + 360) % 360;
  };

  const stations = terrain.stations.map((place, k): StationWeather => {
    const s = {
      seaLevelTempC: read('temp', place),
      windKmh: read('wind', place),
      precipMmh: read('precip', place),
      cloudPct: read('cloud', place),
      snowMmh: read('snow', place),
      lightning: read('lightning', place),
      depthCm: read('snow-height', place),
      quality: read('snow-quality', place),
      newSnowCm: new Float32Array(DAY_STEPS),
    };
    if (!withNewSnow) return { ...s, warnings: [] };
    const earlier = finestBefore === null ? null : read('snow', place, before);
    // Today has no day before in the files. The snow quality then still tells of a fresh fall.
    const isEarlierKnown = earlier !== null && !Number.isNaN(earlier[23]);
    const isUnknown = !isEarlierKnown && s.quality[0] >= RULES.snow.freshQuality;
    const cm = (v: number) => (v > 0 ? v * SNOW_CM_PER_MM : 0);
    for (let h = 0; h < DAY_STEPS; h++) {
      for (let k2 = h - 23; k2 <= h; k2++) s.newSnowCm[h] += k2 >= 0 ? cm(s.snowMmh[k2]) : cm(earlier?.[k2 + 24] ?? 0);
      if (isUnknown) s.newSnowCm[h] = NaN;
    }
    const from = windFrom(place);
    return { ...s, warnings: Array.from({ length: DAY_STEPS }, (_, h) => warningAt(s, from(h), h, terrain, k)) };
  });

  const top = stations[terrain.stationOf[terrain.topIndex]].windKmh;
  const from = windFrom(terrain.topIndex);
  const topWindKmh = top.map((kmh, h) => {
    const deg = from(h);
    return terrain.topRelief && !Number.isNaN(deg) ? kmh * windTerrainFactor(terrain.topRelief, 0, 0, deg) : kmh;
  });
  return { stations, topWindKmh, isComplete };
}
