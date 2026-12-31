import { AVALANCHE_PROVIDERS, EAWS_REGION_GROUPS, formatLocalDate } from '../config/alps';
import {
  AVALANCHE_PROBLEM_LABELS,
  dangerStringToLevel,
  EAWS_DANGER_SCALE,
} from '../config/scales';
import type {
  AvalancheDangerRating,
  AvalancheProblem,
  AvalancheRegionData,
  EawsRegionProperties,
  GeoJsonFeature,
  GeoJsonFeatureCollection,
  GeoJsonGeometry,
  SlabsRegionSummary,
} from '../types';

import { isDeviceOnline } from '../platform/ios';
import { getKvRecord, putKvRecord } from './offline-store';

const CACHE_KEY = 'mt_avalanche_cache_v1';
const AVALANCHE_KV_KEY = 'avalanche:bulletins';
const TREELINE_ELEVATION_M = 1900;

const ASPECT_BITS: Record<string, number> = {
  N: 1,
  NE: 2,
  E: 4,
  SE: 8,
  S: 16,
  SW: 32,
  W: 64,
  NW: 128,
};

const ASPECT_ORDER = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;

export function aspectsToBitmask(aspects: string[]): number {
  let mask = 0;
  for (const raw of aspects) {
    const bit = ASPECT_BITS[raw.trim().toUpperCase()];
    if (bit !== undefined) {
      mask |= bit;
    }
  }
  return mask;
}

export function bitmaskToAspects(mask: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < ASPECT_ORDER.length; i++) {
    if ((mask & (1 << i)) !== 0) {
      out.push(ASPECT_ORDER[i]);
    }
  }
  return out;
}

interface CaamlPayload {
  bulletins?: CaamlBulletin[];
}

interface CaamlDangerRating {
  mainValue?: string;
  elevation?: {
    lowerBound?: string;
    upperBound?: string;
  };
  validTimePeriod?: string;
  aspects?: string[];
  customData?: {
    CH?: {
      subdivision?: string;
    };
  };
}

interface CaamlBulletin {
  bulletinID?: string;
  publicationTime?: string;
  validTime?: {
    startTime?: string;
    endTime?: string;
  };
  regions?: Array<{
    regionID?: string;
    name?: string;
  }>;
  dangerRatings?: CaamlDangerRating[];
  avalancheProblems?: Array<{
    problemType?: string;
    aspects?: string[];
    elevation?: {
      lowerBound?: string;
      upperBound?: string;
    };
    dangerRatingValue?: string;
    avalancheSize?: number;
    snowpackStability?: string;
    frequency?: string;
    comment?: string;
  }>;
  highlights?: string;
  avalancheActivity?: {
    highlights?: string;
    comment?: string;
  };
}

function parseSubdivision(raw?: string): 'minus' | 'neutral' | 'plus' | undefined {
  const norm = raw?.trim().toLowerCase();
  if (norm === 'minus' || norm === 'neutral' || norm === 'plus') {
    return norm;
  }
  return undefined;
}

function subdivisionOffset(sub?: 'minus' | 'neutral' | 'plus'): number {
  if (sub === 'minus') return -0.33;
  if (sub === 'plus') return 0.33;
  return 0;
}

function parseElevationBound(bound?: string): number | null {
  if (!bound) return null;
  const trimmed = bound.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === 'treeline') return TREELINE_ELEVATION_M;
  const num = Number(trimmed);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function extractCriticalElevation(
  ratings: AvalancheDangerRating[],
  problems: AvalancheProblem[],
  maxNumericDL: number
): { criticalElevationM: number | null; elevationDirection: 'above' | 'below' | 'all' } {
  const topRatings = ratings.filter(
    (r) => r.numericLevel > 0 && Math.abs(r.numericLevel - maxNumericDL) < 0.01
  );

  for (const r of topRatings) {
    const lower = parseElevationBound(r.lowerBound);
    if (lower !== null) {
      return { criticalElevationM: lower, elevationDirection: 'above' };
    }
    const upper = parseElevationBound(r.upperBound);
    if (upper !== null) {
      return { criticalElevationM: upper, elevationDirection: 'below' };
    }
  }

  for (const p of problems) {
    const lower = parseElevationBound(p.lowerBound);
    if (lower !== null) {
      return { criticalElevationM: lower, elevationDirection: 'above' };
    }
    const upper = parseElevationBound(p.upperBound);
    if (upper !== null) {
      return { criticalElevationM: upper, elevationDirection: 'below' };
    }
  }

  return { criticalElevationM: null, elevationDirection: 'all' };
}

export function parseCaamlBulletins(
  payload: CaamlPayload,
  regionGroup: string,
  bulletinDate?: string
): Map<string, AvalancheRegionData> {
  const result = new Map<string, AvalancheRegionData>();
  const provider = AVALANCHE_PROVIDERS[regionGroup] ?? {
    name: regionGroup,
    url: 'https://www.avalanches.org/',
  };

  for (const bulletin of payload.bulletins ?? []) {
    const ratings: AvalancheDangerRating[] = (bulletin.dangerRatings ?? []).map((r) => {
      const level = dangerStringToLevel(r.mainValue);
      const subdivision = parseSubdivision(r.customData?.CH?.subdivision);
      const numericLevel =
        level > 0
          ? Math.max(1, Math.min(5, Number((level + subdivisionOffset(subdivision)).toFixed(2))))
          : 0;
      return {
        level,
        numericLevel,
        subdivision,
        label: EAWS_DANGER_SCALE[level]?.label ?? 'No rating',
        mainValue: r.mainValue ?? 'no_rating',
        lowerBound: r.elevation?.lowerBound,
        upperBound: r.elevation?.upperBound,
        validTimePeriod: r.validTimePeriod,
        aspects: r.aspects,
      };
    });

    let maxLevel = 0;
    let numericDL = 0;
    let topSubdivision: 'minus' | 'neutral' | 'plus' | undefined;
    let earlierMax = 0;
    let laterMax = 0;
    let allDayMax = 0;

    for (const r of ratings) {
      if (r.level > maxLevel) maxLevel = r.level;
      if (r.numericLevel > numericDL) {
        numericDL = r.numericLevel;
        topSubdivision = r.subdivision;
      }

      const period = r.validTimePeriod?.trim().toLowerCase();
      if (period === 'earlier') {
        if (r.numericLevel > earlierMax) earlierMax = r.numericLevel;
      } else if (period === 'later') {
        if (r.numericLevel > laterMax) laterMax = r.numericLevel;
      } else {
        if (r.numericLevel > allDayMax) allDayMax = r.numericLevel;
      }
    }

    const amRaw = Math.max(earlierMax, allDayMax);
    const pmRaw = Math.max(laterMax, allDayMax);
    const amLevel = amRaw > 0 ? amRaw : numericDL > 0 ? numericDL : undefined;
    const pmLevel = pmRaw > 0 ? pmRaw : numericDL > 0 ? numericDL : undefined;

    const scale = EAWS_DANGER_SCALE[maxLevel] ?? EAWS_DANGER_SCALE[0];

    const problems: AvalancheProblem[] = (bulletin.avalancheProblems ?? []).map((p) => ({
      problemType: p.problemType ?? 'unknown',
      label:
        AVALANCHE_PROBLEM_LABELS[p.problemType ?? ''] ??
        (p.problemType ?? 'Unknown').replace(/_/g, ' '),
      aspects: p.aspects ?? [],
      lowerBound: p.elevation?.lowerBound,
      upperBound: p.elevation?.upperBound,
      dangerRatingValue: p.dangerRatingValue,
      avalancheSize: p.avalancheSize,
      snowpackStability: p.snowpackStability,
      frequency: p.frequency,
      comment: p.comment,
    }));

    const { criticalElevationM, elevationDirection } = extractCriticalElevation(
      ratings,
      problems,
      numericDL
    );

    const aspectSet = new Set<string>();
    for (const p of problems) {
      for (const a of p.aspects) aspectSet.add(a);
    }
    if (aspectSet.size === 0) {
      for (const r of ratings) {
        for (const a of r.aspects ?? []) aspectSet.add(a);
      }
    }

    const highlights = bulletin.avalancheActivity?.highlights ?? bulletin.highlights;
    const activityComment = bulletin.avalancheActivity?.comment;

    for (const region of bulletin.regions ?? []) {
      const regionId = region.regionID;
      if (!regionId) continue;

      result.set(regionId, {
        regionId,
        regionGroup,
        regionName: region.name ?? regionId,
        maxLevel,
        numericDL,
        subdivision: topSubdivision,
        amLevel,
        pmLevel,
        criticalElevationM,
        elevationDirection,
        dangerLabel: scale.label,
        fillColor: scale.color,
        ratings,
        problems,
        criticalAspects: Array.from(aspectSet),
        highlights,
        activityComment,
        validFrom: bulletin.validTime?.startTime,
        validUntil: bulletin.validTime?.endTime,
        publicationTime: bulletin.publicationTime,
        providerName: provider.name,
        providerUrl: provider.url,
        bulletinDate,
      });
    }
  }

  return result;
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

function pointInPolygon(lng: number, lat: number, rings: number[][][]): boolean {
  if (rings.length === 0 || !pointInRing(lng, lat, rings[0])) return false;
  for (let i = 1; i < rings.length; i++) {
    if (pointInRing(lng, lat, rings[i])) return false; // inside hole
  }
  return true;
}

export function findRegionAtPoint(
  collection: GeoJsonFeatureCollection<GeoJsonGeometry, EawsRegionProperties>,
  lng: number,
  lat: number
): GeoJsonFeature<GeoJsonGeometry, EawsRegionProperties> | null {
  for (const feature of collection.features) {
    const bbox = feature.properties?.bbox;
    if (bbox && (lng < bbox[0] || lng > bbox[2] || lat < bbox[1] || lat > bbox[3])) {
      continue;
    }

    const geom = feature.geometry;
    if (geom.type === 'Polygon') {
      if (pointInPolygon(lng, lat, geom.coordinates)) return feature;
    } else if (geom.type === 'MultiPolygon') {
      for (const poly of geom.coordinates) {
        if (pointInPolygon(lng, lat, poly)) return feature;
      }
    }
  }
  return null;
}

function extractOuterRings(geom: GeoJsonGeometry): number[][][] {
  if (geom.type === 'Polygon') {
    return geom.coordinates.length > 0 ? [geom.coordinates[0]] : [];
  }
  if (geom.type === 'MultiPolygon') {
    const rings: number[][][] = [];
    for (const poly of geom.coordinates) {
      if (poly.length > 0) rings.push(poly[0]);
    }
    return rings;
  }
  return [];
}

function computeRingsBboxAndCentroid(
  rings: number[][][],
  fallbackBbox?: [number, number, number, number]
): { bbox: [number, number, number, number]; centroid: [number, number] } {
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;

  let totalArea = 0;
  let weightedCx = 0;
  let weightedCy = 0;

  for (const ring of rings) {
    if (ring.length < 3) continue;
    let area2 = 0;
    let cx = 0;
    let cy = 0;

    for (let i = 0; i < ring.length; i++) {
      const [x0, y0] = ring[i];
      if (x0 < west) west = x0;
      if (x0 > east) east = x0;
      if (y0 < south) south = y0;
      if (y0 > north) north = y0;

      const [x1, y1] = ring[(i + 1) % ring.length];
      const cross = x0 * y1 - x1 * y0;
      area2 += cross;
      cx += (x0 + x1) * cross;
      cy += (y0 + y1) * cross;
    }

    const absArea = Math.abs(area2) * 0.5;
    if (absArea > 1e-10) {
      const ringCx = cx / (3 * area2);
      const ringCy = cy / (3 * area2);
      weightedCx += ringCx * absArea;
      weightedCy += ringCy * absArea;
      totalArea += absArea;
    }
  }

  const bbox: [number, number, number, number] =
    Number.isFinite(west) && Number.isFinite(east)
      ? [west, south, east, north]
      : fallbackBbox ?? [0, 0, 0, 0];

  const centroid: [number, number] =
    totalArea > 1e-10
      ? [weightedCx / totalArea, weightedCy / totalArea]
      : [(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2];

  return { bbox, centroid };
}

function addDays(date: Date, days: number): string {
  return formatLocalDate(new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, 12));
}

/** Days whose files are asked for, the best first. Bulletins appear at most one day ahead. */
export function buildFetchDates(requestedDate?: string, now = new Date()): string[] {
  const [yesterday, today, tomorrow] = [-1, 0, 1].map((d) => addDays(now, d));
  if (!requestedDate || requestedDate === today) return [today, yesterday];
  if (requestedDate < today) return [requestedDate];
  return [tomorrow, today, yesterday];
}

/** Around noon in the Alps. Bulletins change in the evening or in the morning. */
const noonOf = (day: string) => Date.parse(`${day}T11:00:00Z`);

/** The day whose noon a bulletin is valid at. */
export function bulletinDay(b: AvalancheRegionData): string | undefined {
  const from = Date.parse(b.validFrom ?? '');
  const until = Date.parse(b.validUntil ?? '');
  if (Number.isFinite(from) && Number.isFinite(until)) {
    for (const ms of [until, until - 86400_000]) {
      const day = new Date(ms).toISOString().slice(0, 10);
      if (noonOf(day) >= from && noonOf(day) < until) return day;
    }
  }
  return b.bulletinDate;
}

/** A bulletin that is valid for several days covers each of them. */
export function isBulletinForDay(b: AvalancheRegionData, day: string): boolean {
  const from = Date.parse(b.validFrom ?? '');
  const until = Date.parse(b.validUntil ?? '');
  if (Number.isFinite(from) && Number.isFinite(until)) return noonOf(day) >= from && noonOf(day) < until;
  return b.bulletinDate === day;
}

function createTimeoutSignal(ms: number): { signal: AbortSignal; cleanup: () => void } {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return { signal: AbortSignal.timeout(ms), cleanup: () => {} };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return {
    signal: ctrl.signal,
    cleanup: () => clearTimeout(timer),
  };
}

async function fetchRegionGroupBulletin(
  code: string,
  requestedDate?: string
): Promise<Map<string, AvalancheRegionData>> {
  const dates = buildFetchDates(requestedDate);

  for (const dateStr of dates) {
    const t = createTimeoutSignal(7000);
    try {
      const url = `https://static.avalanche.report/eaws_bulletins/${dateStr}/${dateStr}-${code}.json`;
      const res = await fetch(url, { signal: t.signal });
      if (res.ok) {
        const json = (await res.json()) as CaamlPayload;
        const parsed = parseCaamlBulletins(json, code, dateStr);
        if (parsed.size > 0) return parsed;
      }
    } catch {
      // Try next date or fallback
    } finally {
      t.cleanup();
    }
  }

  // These addresses always hold the newest bulletin, whatever day is selected
  const fallbackDate = formatLocalDate(new Date());

  // Fallback for Switzerland via official SLF GeoJSON API
  if (code === 'CH') {
    const t = createTimeoutSignal(7000);
    try {
      const res = await fetch('https://aws.slf.ch/api/bulletin/caaml/en/geojson', {
        signal: t.signal,
      });
      if (res.ok) {
        const fc = (await res.json()) as GeoJsonFeatureCollection;
        const bulletins = (fc.features ?? []).map((f) => f.properties as CaamlBulletin);
        return parseCaamlBulletins({ bulletins }, 'CH', fallbackDate);
      }
    } catch {
      // Ignore fallback error
    } finally {
      t.cleanup();
    }
  }

  // Fallback for Euregio regions
  if (code === 'AT-07' || code === 'IT-32-BZ' || code === 'IT-32-TN') {
    const t = createTimeoutSignal(7000);
    try {
      const res = await fetch('https://avalanche.report/bulletins/latest/EUREGIO_en_CAAMLv6.json', {
        signal: t.signal,
      });
      if (res.ok) {
        const json = (await res.json()) as CaamlPayload;
        return parseCaamlBulletins(json, code, fallbackDate);
      }
    } catch {
      // Ignore fallback error
    } finally {
      t.cleanup();
    }
  }

  return new Map();
}

const CACHE_KEEP_DAYS = 7;

/** Regions that did not load keep the bulletin saved before, for the use without internet. */
async function withSavedBulletins(
  fresh: Map<string, AvalancheRegionData>
): Promise<Map<string, AvalancheRegionData>> {
  const oldest = addDays(new Date(), -CACHE_KEEP_DAYS);
  const merged = new Map(fresh);
  for (const [id, saved] of await loadBulletinsFromCacheAsync()) {
    if (!merged.has(id) && (bulletinDay(saved) ?? '') >= oldest) merged.set(id, saved);
  }
  return merged;
}

interface CachedBulletinsPayload {
  savedAt: number;
  entries: Array<[string, AvalancheRegionData]>;
}

function saveBulletinsToCache(bulletins: Map<string, AvalancheRegionData>): void {
  const payload: CachedBulletinsPayload = {
    savedAt: Date.now(),
    entries: Array.from(bulletins.entries()),
  };
  void putKvRecord(AVALANCHE_KV_KEY, payload);
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(CACHE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota / private mode / Node errors
  }
}

function parseCachedPayload(parsed: CachedBulletinsPayload | null): Map<string, AvalancheRegionData> {
  const out = new Map<string, AvalancheRegionData>();
  if (!Array.isArray(parsed?.entries)) return out;
  for (const entry of parsed.entries) {
    if (Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && entry[1]) {
      out.set(entry[0], entry[1]);
    }
  }
  return out;
}

function loadBulletinsFromCacheSync(): Map<string, AvalancheRegionData> {
  try {
    if (typeof localStorage === 'undefined') return new Map();
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return new Map();
    return parseCachedPayload(JSON.parse(raw) as CachedBulletinsPayload);
  } catch {
    return new Map();
  }
}

async function loadBulletinsFromCacheAsync(): Promise<Map<string, AvalancheRegionData>> {
  const kv = await getKvRecord<CachedBulletinsPayload>(AVALANCHE_KV_KEY);
  if (kv) {
    const map = parseCachedPayload(kv);
    if (map.size > 0) return map;
  }
  return loadBulletinsFromCacheSync();
}

function bboxesIntersect(
  a: [number, number, number, number],
  b: [number, number, number, number]
): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

export class AvalancheService {
  private geojson: GeoJsonFeatureCollection<GeoJsonGeometry, EawsRegionProperties> | null = null;
  private bulletins = new Map<string, AvalancheRegionData>();
  private regionMeta = new Map<
    string,
    {
      bbox: [number, number, number, number];
      centroid: [number, number];
      rings: number[][][];
    }
  >();
  private lastRequestedDate: string | undefined;
  private loadedFromCache = false;
  private loadSeq = 0;
  private version = 0;
  private loadingDate: string | undefined;
  private loadPromise: Promise<{
    geojson: GeoJsonFeatureCollection<GeoJsonGeometry, EawsRegionProperties>;
    loadedRegions: number;
    totalRegions: number;
    fromCache: boolean;
  }> | null = null;

  async load(dateStr?: string, forceRefresh = false): Promise<{
    geojson: GeoJsonFeatureCollection<GeoJsonGeometry, EawsRegionProperties>;
    loadedRegions: number;
    totalRegions: number;
    fromCache: boolean;
  }> {
    const online = isDeviceOnline();
    if (
      !forceRefresh &&
      !(this.loadedFromCache && online) &&
      this.geojson &&
      this.bulletins.size > 0 &&
      (dateStr === undefined || dateStr === this.lastRequestedDate)
    ) {
      return {
        geojson: this.geojson,
        loadedRegions: this.bulletins.size,
        totalRegions: this.geojson.features.length,
        fromCache: this.loadedFromCache,
      };
    }
    if (!forceRefresh && this.loadPromise && this.loadingDate === dateStr) return this.loadPromise;

    this.loadingDate = dateStr;
    const seq = ++this.loadSeq;

    const promise = (async () => {
      const mod = await import('./eaws-alps-regions.json');
      const fc = structuredClone(mod.default) as unknown as GeoJsonFeatureCollection<
        GeoJsonGeometry,
        EawsRegionProperties
      >;

      for (const feature of fc.features) {
        const rings = extractOuterRings(feature.geometry);
        const { bbox, centroid } = computeRingsBboxAndCentroid(rings, feature.properties.bbox);
        feature.properties.bbox = bbox;
        this.regionMeta.set(feature.properties.id, { bbox, centroid, rings });
      }

      const freshBulletins = new Map<string, AvalancheRegionData>();
      if (online) {
        const results = await Promise.allSettled(
          EAWS_REGION_GROUPS.map((code) => fetchRegionGroupBulletin(code, dateStr))
        );
        for (const r of results) {
          if (r.status === 'fulfilled') {
            for (const [id, data] of r.value.entries()) {
              freshBulletins.set(id, data);
            }
          }
        }
      }

      let bulletins = freshBulletins;
      let fromCache = false;
      if (freshBulletins.size > 0) {
        const saved = await withSavedBulletins(freshBulletins);
        // A bulletin that did not load now but is as new as a loaded one could be is still shown
        const oldestShown = buildFetchDates(dateStr).at(-1)!;
        bulletins = new Map([...saved].filter(([id, b]) => freshBulletins.has(id) || (bulletinDay(b) ?? '') >= oldestShown));
        if (seq === this.loadSeq) saveBulletinsToCache(saved);
      } else {
        bulletins = await loadBulletinsFromCacheAsync();
        fromCache = bulletins.size > 0;
      }
      for (const b of bulletins.values()) {
        b.isForOtherDay = dateStr !== undefined && !isBulletinForDay(b, dateStr);
      }
      // An answer for a day that is no longer selected must not replace the current one
      const isCurrent = seq === this.loadSeq;
      if (isCurrent) {
        this.bulletins = bulletins;
        this.version += 1;
        this.loadedFromCache = fromCache;
        this.lastRequestedDate = dateStr;
      }

      let matched = 0;
      for (const feature of fc.features) {
        const id = feature.properties.id;
        const meta = this.regionMeta.get(id);
        const bulletin = bulletins.get(id);
        if (bulletin) {
          if (meta) {
            bulletin.bbox = meta.bbox;
            bulletin.centroid = meta.centroid;
          }
          feature.properties.dangerLevel = bulletin.maxLevel;
          feature.properties.dangerLabel = bulletin.dangerLabel;
          feature.properties.fillColor = bulletin.fillColor;
          feature.properties.regionName = bulletin.regionName;
          feature.properties.hasBulletin = true;
          matched++;
        } else {
          feature.properties.dangerLevel = 0;
          feature.properties.dangerLabel = EAWS_DANGER_SCALE[0].label;
          feature.properties.fillColor = EAWS_DANGER_SCALE[0].color;
          feature.properties.regionName = feature.properties.name ?? id;
          feature.properties.hasBulletin = false;
        }
      }

      if (isCurrent) this.geojson = fc;
      return {
        geojson: fc,
        loadedRegions: matched,
        totalRegions: fc.features.length,
        fromCache,
      };
    })().finally(() => {
      if (this.loadPromise === promise) {
        this.loadPromise = null;
      }
    });

    this.loadPromise = promise;
    return promise;
  }

  lookupAtPoint(lng: number, lat: number): AvalancheRegionData | null {
    if (!this.geojson) return null;
    const feature = findRegionAtPoint(this.geojson, lng, lat);
    if (!feature) return null;

    const id = feature.properties.id;
    const live = this.bulletins.get(id);
    if (live) return live;

    const group = feature.properties.regionGroup;
    const provider = AVALANCHE_PROVIDERS[group] ?? {
      name: group,
      url: 'https://www.avalanches.org/',
    };
    const meta = this.regionMeta.get(id);
    return {
      regionId: id,
      regionGroup: group,
      regionName: feature.properties.regionName ?? feature.properties.name ?? id,
      maxLevel: 0,
      numericDL: 0,
      criticalElevationM: null,
      elevationDirection: 'all',
      dangerLabel: 'No rating',
      fillColor: EAWS_DANGER_SCALE[0].color,
      ratings: [],
      problems: [],
      criticalAspects: [],
      highlights: 'No active bulletin for this region.',
      providerName: provider.name,
      providerUrl: provider.url,
      bbox: meta?.bbox ?? feature.properties.bbox,
      centroid: meta?.centroid,
    };
  }

  getSlabsRegionSummaries(): SlabsRegionSummary[] {
    const summaries: SlabsRegionSummary[] = [];
    for (const [id, bulletin] of this.bulletins.entries()) {
      if (bulletin.numericDL <= 0) continue;
      const meta = this.regionMeta.get(id);
      if (!meta || meta.rings.length === 0) continue;

      const rawMask = aspectsToBitmask(bulletin.criticalAspects);
      // If a bulletin has no valid aspect restriction listed, all aspects are considered affected
      const criticalAspectsMask = rawMask > 0 ? rawMask : 255;

      summaries.push({
        id,
        regionName: bulletin.regionName,
        bbox: meta.bbox,
        centroid: meta.centroid,
        rings: meta.rings,
        numericDL: bulletin.numericDL,
        amLevel: bulletin.amLevel,
        pmLevel: bulletin.pmLevel,
        criticalElevationM: bulletin.criticalElevationM,
        elevationDirection: bulletin.elevationDirection,
        criticalAspectsMask,
      });
    }
    return summaries;
  }

  /** Days other than the selected one whose bulletins are shown inside the view, oldest first. */
  getOtherDaysInView(bbox: [number, number, number, number]): string[] {
    const days = new Set<string>();
    for (const [id, b] of this.bulletins) {
      const regBbox = b.bbox ?? this.regionMeta.get(id)?.bbox;
      if (!b.isForOtherDay || b.maxLevel <= 0 || !regBbox || !bboxesIntersect(regBbox, bbox)) continue;
      const day = bulletinDay(b);
      if (day) days.add(day);
    }
    return [...days].sort();
  }

  /** Changes whenever other bulletins are loaded. */
  getVersion(): number {
    return this.version;
  }

  getAllBulletins(): AvalancheRegionData[] {
    return Array.from(this.bulletins.values());
  }

  getViewportRange(bbox: [number, number, number, number]): { min: number; max: number } | null {
    let min = Infinity;
    let max = -Infinity;

    for (const [id, bulletin] of this.bulletins.entries()) {
      if (bulletin.maxLevel <= 0) continue;
      const regBbox = bulletin.bbox ?? this.regionMeta.get(id)?.bbox;
      if (!regBbox || !bboxesIntersect(regBbox, bbox)) continue;

      if (bulletin.maxLevel < min) min = bulletin.maxLevel;
      if (bulletin.maxLevel > max) max = bulletin.maxLevel;
    }

    if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
    return { min, max };
  }
}
