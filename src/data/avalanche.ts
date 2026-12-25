import { AVALANCHE_PROVIDERS, EAWS_REGION_GROUPS } from '../config/alps';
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
} from '../types';

interface CaamlPayload {
  bulletins?: CaamlBulletin[];
}

interface CaamlBulletin {
  bulletinID?: string;
  validTime?: {
    startTime?: string;
    endTime?: string;
  };
  regions?: Array<{
    regionID?: string;
    name?: string;
  }>;
  dangerRatings?: Array<{
    mainValue?: string;
    elevation?: {
      lowerBound?: string;
      upperBound?: string;
    };
    validTimePeriod?: string;
    aspects?: string[];
  }>;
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
      return {
        level,
        label: EAWS_DANGER_SCALE[level]?.label ?? 'No rating',
        mainValue: r.mainValue ?? 'no_rating',
        lowerBound: r.elevation?.lowerBound,
        upperBound: r.elevation?.upperBound,
        validTimePeriod: r.validTimePeriod,
        aspects: r.aspects,
      };
    });

    const maxLevel = ratings.reduce((acc, r) => Math.max(acc, r.level), 0);
    const scale = EAWS_DANGER_SCALE[maxLevel] ?? EAWS_DANGER_SCALE[0];

    const problems: AvalancheProblem[] = (bulletin.avalancheProblems ?? []).map((p) => ({
      problemType: p.problemType ?? 'unknown',
      label: AVALANCHE_PROBLEM_LABELS[p.problemType ?? ''] ?? (p.problemType ?? 'Unknown').replace(/_/g, ' '),
      aspects: p.aspects ?? [],
      lowerBound: p.elevation?.lowerBound,
      upperBound: p.elevation?.upperBound,
      dangerRatingValue: p.dangerRatingValue,
      avalancheSize: p.avalancheSize,
      snowpackStability: p.snowpackStability,
      frequency: p.frequency,
      comment: p.comment,
    }));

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
        dangerLabel: scale.label,
        fillColor: scale.color,
        ratings,
        problems,
        criticalAspects: Array.from(aspectSet),
        highlights,
        activityComment,
        validFrom: bulletin.validTime?.startTime,
        validUntil: bulletin.validTime?.endTime,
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

function formatUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

async function fetchRegionGroupBulletin(code: string): Promise<Map<string, AvalancheRegionData>> {
  const now = new Date();
  const yesterday = new Date(now.getTime() - 86400_000);
  const dates = [formatUtcDate(now), formatUtcDate(yesterday)];

  for (const dateStr of dates) {
    try {
      const url = `https://static.avalanche.report/eaws_bulletins/${dateStr}/${dateStr}-${code}.json`;
      const res = await fetch(url, { signal: AbortSignal.timeout(7000) });
      if (res.ok) {
        const json = (await res.json()) as CaamlPayload;
        const parsed = parseCaamlBulletins(json, code, dateStr);
        if (parsed.size > 0) return parsed;
      }
    } catch {
      // Try next date or fallback
    }
  }

  // Fallback for Switzerland via official SLF GeoJSON API
  if (code === 'CH') {
    try {
      const res = await fetch('https://aws.slf.ch/api/bulletin/caaml/en/geojson', {
        signal: AbortSignal.timeout(7000),
      });
      if (res.ok) {
        const fc = (await res.json()) as GeoJsonFeatureCollection;
        const bulletins = (fc.features ?? []).map((f) => f.properties as CaamlBulletin);
        return parseCaamlBulletins({ bulletins }, 'CH', formatUtcDate(now));
      }
    } catch {
      // Ignore fallback error
    }
  }

  // Fallback for Euregio regions
  if (code === 'AT-07' || code === 'IT-32-BZ' || code === 'IT-32-TN') {
    try {
      const res = await fetch('https://avalanche.report/bulletins/latest/EUREGIO_en_CAAMLv6.json', {
        signal: AbortSignal.timeout(7000),
      });
      if (res.ok) {
        const json = (await res.json()) as CaamlPayload;
        return parseCaamlBulletins(json, code, formatUtcDate(now));
      }
    } catch {
      // Ignore fallback error
    }
  }

  return new Map();
}

export class AvalancheService {
  private geojson: GeoJsonFeatureCollection<GeoJsonGeometry, EawsRegionProperties> | null = null;
  private bulletins = new Map<string, AvalancheRegionData>();
  private loadPromise: Promise<{
    geojson: GeoJsonFeatureCollection<GeoJsonGeometry, EawsRegionProperties>;
    loadedRegions: number;
    totalRegions: number;
  }> | null = null;

  async load(): Promise<{
    geojson: GeoJsonFeatureCollection<GeoJsonGeometry, EawsRegionProperties>;
    loadedRegions: number;
    totalRegions: number;
  }> {
    if (this.geojson && this.bulletins.size > 0) {
      return {
        geojson: this.geojson,
        loadedRegions: this.bulletins.size,
        totalRegions: this.geojson.features.length,
      };
    }
    if (this.loadPromise) return this.loadPromise;

    this.loadPromise = (async () => {
      const mod = await import('./eaws-alps-regions.json');
      const fc = structuredClone(mod.default) as unknown as GeoJsonFeatureCollection<
        GeoJsonGeometry,
        EawsRegionProperties
      >;

      const results = await Promise.allSettled(
        EAWS_REGION_GROUPS.map((code) => fetchRegionGroupBulletin(code))
      );

      this.bulletins.clear();
      for (const r of results) {
        if (r.status === 'fulfilled') {
          for (const [id, data] of r.value.entries()) {
            this.bulletins.set(id, data);
          }
        }
      }

      let matched = 0;
      for (const feature of fc.features) {
        const id = feature.properties.id;
        const bulletin = this.bulletins.get(id);
        if (bulletin) {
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

      this.geojson = fc;
      return {
        geojson: fc,
        loadedRegions: matched,
        totalRegions: fc.features.length,
      };
    })().finally(() => {
      this.loadPromise = null;
    });

    return this.loadPromise;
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
    return {
      regionId: id,
      regionGroup: group,
      regionName: feature.properties.regionName ?? feature.properties.name ?? id,
      maxLevel: 0,
      dangerLabel: 'No rating',
      fillColor: EAWS_DANGER_SCALE[0].color,
      ratings: [],
      problems: [],
      criticalAspects: [],
      highlights: 'No active CAAMLv6 bulletin returned for this micro-region right now.',
      providerName: provider.name,
      providerUrl: provider.url,
    };
  }
}
