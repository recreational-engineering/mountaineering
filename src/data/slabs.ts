import type {
  AvalancheRegionData,
  DemSample,
  SlabsBreakdown,
  SlabsRegionSummary,
  WarningFlag,
  WeatherPointSample,
} from '../types';
import { aspectsToBitmask } from './avalanche';
import {
  computeSlopeAndAspect,
  lngLatToTilePixel,
  metersPerPixelAtLat,
  type DemTile,
} from './dem';

const BORDER_BLEND_DEG = 0.03; // ~2.5-3.3 km smooth transition band across micro-region borders
/** Danger level 5 reaches this far beyond its border, about 1 km, at its full level. */
const DL5_FULL_DEG = 0.012;
const ON_BORDER_TOL_DEG = 0.001;

export interface Slabs1LRInput {
  msa40Deg: number;
  elevationM: number;
  dangerLevel: number;
  dceM: number;
  aof: number;
}

export interface Slabs1LRResult {
  relativeRisk: number;
  exposureScore: number;
  tier: 'lower' | 'elevated' | 'high' | 'extreme';
  effectiveDL: number;
}

export interface BlendedSlabsInputs {
  dangerLevel: number;
  criticalElevationM: number | null;
  elevationDirection: 'above' | 'below' | 'all';
  criticalAspectsMask: number;
  aspectWeights: Float32Array; // length 8 (N, NE, E, SE, S, SW, W, NW)
  primaryRegionId: string;
  primaryRegionName: string;
}

export interface EvaluateSlabsPointParams {
  dem: DemSample;
  bulletin: AvalancheRegionData | null;
  regions?: SlabsRegionSummary[];
  weather?: WeatherPointSample | null;
  period?: 'am' | 'pm';
  snowlineMaskEnabled?: boolean;
  demTile?: DemTile | null;
  msa40Deg?: number;
  aof?: number;
  demResolutionM?: number;
}

/**
 * Continuous elevation offset from critical elevation (DCE).
 * Positive inside the critical elevation band, negative outside, 0 when unbounded.
 */
export function computeDce(
  elevationM: number,
  criticalElevationM: number | null,
  direction: 'above' | 'below' | 'all'
): number {
  if (criticalElevationM === null || !Number.isFinite(criticalElevationM) || direction === 'all') {
    return 0;
  }
  if (direction === 'above') {
    return elevationM - criticalElevationM;
  }
  return criticalElevationM - elevationM;
}

/**
 * Returns 1 if the 8-sector cardinal of `aspectDeg` is present in `mask`, else 0.
 * Bit layout: N=1, NE=2, E=4, SE=8, S=16, SW=32, W=64, NW=128.
 */
export function aspectInMask(aspectDeg: number, mask: number): number {
  if (mask <= 0 || !Number.isFinite(aspectDeg)) return 0;
  const norm = ((aspectDeg % 360) + 360) % 360;
  const sector = Math.round(norm / 45) % 8;
  return (mask & (1 << sector)) !== 0 ? 1 : 0;
}

export function aspectDegToSector(aspectDeg: number): number {
  const norm = ((aspectDeg % 360) + 360) % 360;
  return Math.round(norm / 45) % 8;
}

/**
 * Smooth GAM term s1(MSA40): monotone rise from 25° through 30°–40°, capped at 46°.
 */
function s1Msa40(msa40Deg: number): number {
  const m = Math.max(0, Math.min(46, msa40Deg));
  if (m <= 20) return -3.2;
  const t = (m - 32.5) / 4.2;
  const sig = 1 / (1 + Math.exp(-t));
  return -3.2 + 5.4 * sig;
}

/**
 * Smooth GAM term s2(DCE):
 * - Smooth rise from -600 m through 0 m (~5.3x increase from -500 m to 0 m)
 * - Diminishing rise from 0 m to +500 m, capped at +960 m.
 */
function s2Dce(dceM: number): number {
  const d = Math.max(-600, Math.min(960, dceM));
  if (d <= 0) {
    // At d = 0: 0; at d = -500: -1.67 (exp(1.67) ≈ 5.31x); strictly monotone on [-600, 0]
    return (1.67 * (d / 500) * (1 - 0.15 * Math.min(1, Math.abs(d) / 600))) / 0.875;
  }
  return 0.95 * (1 - Math.exp(-d / 450));
}

/**
 * White-box Degraeuwe et al. (2024) SLABS / SLABS-1LR dry-slab exposure model.
 */
export function computeSlabs1LR(input: Slabs1LRInput): Slabs1LRResult {
  const { msa40Deg, dangerLevel, dceM, aof } = input;

  if (dangerLevel >= 5) {
    return {
      relativeRisk: 100,
      exposureScore: 1,
      tier: 'extreme',
      effectiveDL: 5,
    };
  }

  const dl = Math.max(1, Math.min(4.99, dangerLevel));
  const aofClamped = Math.max(0, Math.min(1, Number.isFinite(aof) ? aof : 0));

  // One-Level-Rule (1LR): outside core zone (dceM < 0 or aof < 0.25), smoothly reduce
  // effective DL toward max(1, dl - 1) while preserving strict monotonicity with bulletin DL.
  const elevCore = dceM >= 0 ? 1 : Math.max(0, 1 + dceM / 500);
  const aspectCore = aofClamped >= 0.25 ? 1 : aofClamped / 0.25;
  const coreFactor = Math.min(elevCore, aspectCore);
  const maxReduction = Math.min(1, Math.max(0, dl - 1) * 0.9);
  const effectiveDL = Number((dl - (1 - coreFactor) * maxReduction).toFixed(4));

  // GAM logit matching Degraeuwe et al. (2024) structure
  const logit =
    s1Msa40(msa40Deg) +
    1.461 * (effectiveDL - 2) +
    s2Dce(dceM) +
    0.74 * aofClamped;

  const relativeRisk = Math.exp(logit);
  const exposureScore = 1 / (1 + Math.exp(-(logit - 1.0) / 1.8));

  let tier: 'lower' | 'elevated' | 'high';
  if (exposureScore < 0.35) {
    tier = 'lower';
  } else if (exposureScore < 0.65) {
    tier = 'elevated';
  } else {
    tier = 'high';
  }

  return {
    relativeRisk,
    exposureScore,
    tier,
    effectiveDL,
  };
}

/**
 * Toggleable soft snowline mask (conservative on N-sector aspects NW/N/NE).
 * - N-sector (aspect <= 67.5° or >= 292.5°): < 2 cm -> 0, >= 15 cm -> 1
 * - Other aspects: < 5 cm -> 0, >= 30 cm -> 1
 */
export function computeSnowlineMask(
  snowDepthCm: number | null,
  aspectDeg: number,
  enabled: boolean
): number {
  if (!enabled || snowDepthCm === null || !Number.isFinite(snowDepthCm)) {
    return 1;
  }

  const normAspect = ((aspectDeg % 360) + 360) % 360;
  const isNorthSector = normAspect <= 67.5 || normAspect >= 292.5;

  const minCm = isNorthSector ? 2 : 5;
  const maxCm = isNorthSector ? 15 : 30;

  if (snowDepthCm <= minCm) return 0;
  if (snowDepthCm >= maxCm) return 1;
  return (snowDepthCm - minCm) / (maxCm - minCm);
}

function angularDifferenceDeg(a: number, b: number): number {
  const diff = (((a - b) % 360) + 540) % 360 - 180;
  return Math.abs(diff);
}

export type WarningWeather = Pick<
  WeatherPointSample,
  | 'freshSnow24hCm'
  | 'windSpeedKmh'
  | 'windGustsKmh'
  | 'windDirectionDeg'
  | 'rainMm'
  | 'snowDepthCm'
  | 'temperatureC'
  | 'freezingLevelM'
>;

/**
 * Post-bulletin weather warning flags for avalanche terrain planning.
 */
export function computeAvalancheWarningFlags(
  weather: WarningWeather | null,
  dem: DemSample,
  bulletin: AvalancheRegionData | null
): WarningFlag[] {
  if (!weather) return [];
  const flags: WarningFlag[] = [];

  if (weather.freshSnow24hCm >= 15) {
    const isHigh = weather.freshSnow24hCm >= 30;
    const pubNote = bulletin?.bulletinDate ? ` (bulletin ${bulletin.bulletinDate})` : '';
    flags.push({
      code: 'fresh_snow',
      label: isHigh ? 'Heavy fresh snow' : 'Fresh snow loading',
      detail: `${Math.round(weather.freshSnow24hCm)} cm snow in 24h${pubNote}.`,
      severity: isHigh ? 'high' : 'warn',
    });
  }

  const strongWind = weather.windSpeedKmh >= 35 || weather.windGustsKmh >= 50;
  if (strongWind) {
    const downwindDeg = (weather.windDirectionDeg + 180) % 360;
    const leeDiff = angularDifferenceDeg(dem.aspectDeg, downwindDeg);
    if (leeDiff <= 60) {
      const isHigh = weather.windSpeedKmh >= 55 || weather.windGustsKmh >= 75;
      flags.push({
        code: 'wind_loading',
        label: 'Leeward wind loading',
        detail: `${dem.aspectCardinal} face is leeward of ${Math.round(weather.windSpeedKmh)} km/h wind (gusts ${Math.round(weather.windGustsKmh)} km/h).`,
        severity: isHigh ? 'high' : 'warn',
      });
    }
  }

  if (weather.rainMm >= 1.0 && weather.snowDepthCm >= 10) {
    const isHigh = weather.rainMm >= 3.0;
    flags.push({
      code: 'rain_on_snow',
      label: 'Rain on snow',
      detail: `${weather.rainMm.toFixed(1)} mm/h rain falling on ${Math.round(weather.snowDepthCm)} cm snowpack.`,
      severity: isHigh ? 'high' : 'warn',
    });
  }

  if (
    (weather.temperatureC > 1.5 || weather.freezingLevelM > dem.elevation + 200) &&
    weather.snowDepthCm >= 15
  ) {
    const isHigh = weather.temperatureC > 4.0 || weather.freezingLevelM > dem.elevation + 500;
    flags.push({
      code: 'wet_snow',
      label: 'Wet-snow warming',
      detail: `${weather.temperatureC.toFixed(1)} °C, freezing level ${Math.round(weather.freezingLevelM)} m (terrain ${Math.round(dem.elevation)} m).`,
      severity: isHigh ? 'high' : 'warn',
    });
  }

  return flags;
}

function pointInRing(lng: number, lat: number, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];

    const intersect =
      yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointToSegmentDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-14) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const projX = ax + t * dx;
  const projY = ay + t * dy;
  const ex = px - projX;
  const ey = py - projY;
  return ex * ex + ey * ey;
}

function minDistanceToRings(lng: number, lat: number, rings: number[][][]): number {
  let minSq = Infinity;
  for (const ring of rings) {
    const n = ring.length;
    if (n < 2) continue;
    for (let i = 0; i < n; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % n];
      const dSq = pointToSegmentDistSq(lng, lat, a[0], a[1], b[0], b[1]);
      if (dSq < minSq) minSq = dSq;
    }
  }
  return Math.sqrt(minSq);
}

function regionPeriodDL(region: SlabsRegionSummary, period: 'am' | 'pm'): number {
  return period === 'am'
    ? (region.amLevel ?? region.numericDL)
    : (region.pmLevel ?? region.numericDL);
}

/**
 * Smoothly blends avalanche bulletin inputs across micro-region borders
 * within ~0.03° (~2.5 km) so there are no sharp artificial border jumps.
 * Returns null if no active region (numericDL > 0) covers the point.
 */
export function blendRegionsAtPoint(
  regions: SlabsRegionSummary[],
  lng: number,
  lat: number,
  period: 'am' | 'pm'
): BlendedSlabsInputs | null {
  if (regions.length === 0) return null;

  interface Candidate {
    region: SlabsRegionSummary;
    dl: number;
    inside: boolean;
    distEdge: number;
    weight: number;
  }

  const candidates: Candidate[] = [];
  let hasContainingOrBorder = false;

  for (const region of regions) {
    const dl = regionPeriodDL(region, period);
    if (dl <= 0) continue;

    const [west, south, east, north] = region.bbox;
    if (
      lng < west - BORDER_BLEND_DEG ||
      lng > east + BORDER_BLEND_DEG ||
      lat < south - BORDER_BLEND_DEG ||
      lat > north + BORDER_BLEND_DEG
    ) {
      continue;
    }

    let inside = false;
    for (const ring of region.rings) {
      if (pointInRing(lng, lat, ring)) {
        inside = true;
        break;
      }
    }

    const distEdge = minDistanceToRings(lng, lat, region.rings);
    if (inside || distEdge <= ON_BORDER_TOL_DEG) {
      hasContainingOrBorder = true;
    }

    if (!inside && distEdge >= BORDER_BLEND_DEG) {
      continue;
    }

    // Continuous C0 weight: 1.0 deep inside, 0.5 at border, 0.0 at BORDER_BLEND_DEG outside
    const weight = inside
      ? 0.5 + 0.5 * Math.min(1, distEdge / BORDER_BLEND_DEG)
      : 0.5 * Math.max(0, 1 - distEdge / BORDER_BLEND_DEG);

    if (weight > 1e-4) {
      candidates.push({ region, dl, inside, distEdge, weight });
    }
  }

  if (!hasContainingOrBorder || candidates.length === 0) {
    return null;
  }

  let weightSum = 0;
  let dlSum = 0;
  let ceWeightSum = 0;
  let ceSum = 0;
  const aspectWeights = new Float32Array(8);

  let primary = candidates[0];
  for (const c of candidates) {
    if (c.weight > primary.weight || (c.inside && !primary.inside && c.weight >= primary.weight)) {
      primary = c;
    }
    weightSum += c.weight;
    dlSum += c.dl * c.weight;

    if (c.region.criticalElevationM !== null && c.region.elevationDirection !== 'all') {
      ceSum += c.region.criticalElevationM * c.weight;
      ceWeightSum += c.weight;
    }

    const mask = c.region.criticalAspectsMask;
    for (let s = 0; s < 8; s++) {
      if ((mask & (1 << s)) !== 0) {
        aspectWeights[s] += c.weight;
      }
    }
  }

  let blendedMask = 0;
  for (let s = 0; s < 8; s++) {
    aspectWeights[s] /= weightSum;
    if (aspectWeights[s] >= 0.25) {
      blendedMask |= 1 << s;
    }
  }

  const criticalElevationM = ceWeightSum > 0 ? ceSum / ceWeightSum : null;
  const elevationDirection =
    criticalElevationM !== null ? primary.region.elevationDirection : 'all';

  // Danger level 5 is one uniform hazard: it is not softened inside its region, and fades out beyond it.
  // The first part keeps the full level, as wide as the mesh that the map draws with.
  let dangerLevel = dlSum / weightSum;
  for (const c of candidates) {
    if (c.dl < 5) continue;
    const beyond = c.inside ? 0 : Math.max(0, c.distEdge - DL5_FULL_DEG) / (BORDER_BLEND_DEG - DL5_FULL_DEG);
    dangerLevel = Math.max(dangerLevel, 5 - 4 * beyond);
  }

  return {
    dangerLevel,
    criticalElevationM,
    elevationDirection,
    criticalAspectsMask: blendedMask,
    aspectWeights,
    primaryRegionId: primary.region.id,
    primaryRegionName: primary.region.regionName,
  };
}

/**
 * Samples ~40 m radius 85th-percentile slope (MSA40) and critical-aspect overlap (AOF)
 * from a local DEM tile around (lng, lat).
 */
export function sampleMsa40AndAofFromTile(
  tile: DemTile,
  lng: number,
  lat: number,
  aspectWeights: Float32Array
): { msa40Deg: number; aof: number; demResolutionM: number } {
  const { px, py } = lngLatToTilePixel(lng, lat, tile.z, tile.size);
  const mpp = metersPerPixelAtLat(lat, tile.z, tile.size);
  const radiusPx = Math.max(1, Math.min(10, Math.round(40 / mpp)));

  const slopes: number[] = [];
  let steepCount = 0;
  let steepAspectWeightSum = 0;
  let centerAspectWeight = 0;

  for (let dy = -radiusPx; dy <= radiusPx; dy++) {
    for (let dx = -radiusPx; dx <= radiusPx; dx++) {
      if (dx * dx + dy * dy > radiusPx * radiusPx) continue;
      const sx = Math.max(0, Math.min(tile.size - 1, px + dx));
      const sy = Math.max(0, Math.min(tile.size - 1, py + dy));
      const sample = computeSlopeAndAspect(tile.elevations, tile.size, tile.size, sx, sy, mpp);
      slopes.push(sample.slopeDeg);

      const w = aspectWeights[aspectDegToSector(sample.aspectDeg)];
      if (dx === 0 && dy === 0) centerAspectWeight = w;
      if (sample.slopeDeg > 25) {
        steepCount++;
        steepAspectWeightSum += w;
      }
    }
  }

  slopes.sort((a, b) => a - b);
  const idx85 = Math.min(slopes.length - 1, Math.floor(0.85 * (slopes.length - 1)));
  const msa40Deg = slopes[idx85] ?? 0;
  const aof = steepCount > 0 ? steepAspectWeightSum / steepCount : centerAspectWeight;

  return { msa40Deg, aof, demResolutionM: mpp };
}

/**
 * Evaluates full white-box SLABS-1LR breakdown for pin/click inspection.
 */
export function evaluateSlabsPoint(params: EvaluateSlabsPointParams): SlabsBreakdown {
  const {
    dem,
    bulletin,
    regions,
    weather = null,
    period = 'am',
    snowlineMaskEnabled = false,
    demTile = null,
  } = params;

  const warningFlags = computeAvalancheWarningFlags(weather, dem, bulletin);
  const snowDepthCm = weather ? weather.snowDepthCm : null;
  const snowlineMaskFactor = computeSnowlineMask(snowDepthCm, dem.aspectDeg, snowlineMaskEnabled);

  const blended =
    regions && regions.length > 0
      ? blendRegionsAtPoint(regions, dem.lng, dem.lat, period)
      : null;

  const activeDL =
    blended?.dangerLevel ??
    (bulletin && bulletin.numericDL > 0
      ? period === 'am'
        ? (bulletin.amLevel ?? bulletin.numericDL)
        : (bulletin.pmLevel ?? bulletin.numericDL)
      : 0);

  if (activeDL <= 0) {
    return {
      available: false,
      msa40Deg: params.msa40Deg ?? dem.slopeDeg,
      localSlopeDeg: dem.slopeDeg,
      aspectDeg: dem.aspectDeg,
      aspectCardinal: dem.aspectCardinal,
      elevationM: dem.elevation,
      dangerLevel: 0,
      effectiveDL: 0,
      criticalElevationM: null,
      elevationDirection: 'all',
      dceM: 0,
      aof: 0,
      relativeRisk: 0,
      exposureScore: 0,
      tier: 'unavailable',
      snowlineMaskFactor,
      snowDepthCm,
      warningFlags,
      demResolutionM: params.demResolutionM ?? 13,
      regionId: bulletin?.regionId ?? null,
      regionName: bulletin?.regionName ?? null,
      providerName: bulletin?.providerName ?? null,
      providerUrl: bulletin?.providerUrl ?? null,
      problems: bulletin?.problems ?? [],
      bulletinDate: bulletin?.bulletinDate,
      validPeriod: period,
    };
  }

  const criticalElevationM =
    blended !== null ? blended.criticalElevationM : (bulletin?.criticalElevationM ?? null);
  const elevationDirection =
    blended !== null ? blended.elevationDirection : (bulletin?.elevationDirection ?? 'all');

  let aspectWeights: Float32Array;
  if (blended) {
    aspectWeights = blended.aspectWeights;
  } else {
    aspectWeights = new Float32Array(8);
    const mask =
      bulletin && bulletin.criticalAspects.length > 0
        ? aspectsToBitmask(bulletin.criticalAspects)
        : 255;
    for (let s = 0; s < 8; s++) {
      aspectWeights[s] = (mask & (1 << s)) !== 0 ? 1 : 0;
    }
  }

  let msa40Deg = params.msa40Deg ?? dem.slopeDeg;
  let aof = params.aof ?? aspectWeights[aspectDegToSector(dem.aspectDeg)];
  let demResolutionM = params.demResolutionM ?? 13;

  if (demTile && params.msa40Deg === undefined) {
    const sampled = sampleMsa40AndAofFromTile(demTile, dem.lng, dem.lat, aspectWeights);
    msa40Deg = sampled.msa40Deg;
    if (params.aof === undefined) aof = sampled.aof;
    if (params.demResolutionM === undefined) demResolutionM = sampled.demResolutionM;
  }

  const dceM = computeDce(dem.elevation, criticalElevationM, elevationDirection);
  const slabs = computeSlabs1LR({
    msa40Deg,
    elevationM: dem.elevation,
    dangerLevel: activeDL,
    dceM,
    aof,
  });

  return {
    available: true,
    msa40Deg,
    localSlopeDeg: dem.slopeDeg,
    aspectDeg: dem.aspectDeg,
    aspectCardinal: dem.aspectCardinal,
    elevationM: dem.elevation,
    dangerLevel: activeDL,
    dangerSubLevel: bulletin?.subdivision,
    effectiveDL: slabs.effectiveDL,
    criticalElevationM,
    elevationDirection,
    dceM,
    aof,
    relativeRisk: slabs.relativeRisk,
    exposureScore: slabs.exposureScore,
    tier: slabs.tier,
    snowlineMaskFactor,
    snowDepthCm,
    warningFlags,
    demResolutionM,
    regionId: bulletin?.regionId ?? blended?.primaryRegionId ?? null,
    regionName: bulletin?.regionName ?? blended?.primaryRegionName ?? null,
    providerName: bulletin?.providerName ?? null,
    providerUrl: bulletin?.providerUrl ?? null,
    problems: bulletin?.problems ?? [],
    bulletinDate: bulletin?.bulletinDate,
    validPeriod: period,
  };
}
