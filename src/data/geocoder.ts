import { ALPS_GEO_BBOX, ALPINE_COUNTRIES } from '../config/alps';
import type { GeocodeResult, SavedTour, SearchSuggestion } from '../types';
import { fuzzyScore, normalizeText, searchLocalPoisAndTours } from './alps-poi';
import { searchGoals } from './goal-search';

interface OpenMeteoGeocodeResponse {
  results?: Array<{
    name: string;
    admin1?: string;
    country_code?: string;
    elevation?: number;
    longitude: number;
    latitude: number;
    feature_code?: string;
  }>;
}

const PEAK_FEATURE_CODES = new Set(['MT', 'PK', 'RDGE', 'MTS', 'HLL']);

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export async function searchAlpinePlaces(query: string): Promise<GeocodeResult[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];

  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(
    trimmed
  )}&count=12&language=en&format=json`;
  const res = await fetch(url);
  if (!res.ok) return [];

  const data = (await res.json()) as OpenMeteoGeocodeResponse;
  const rows = data.results ?? [];

  const filtered = rows
    .filter((r) => {
      const inBbox =
        r.longitude >= ALPS_GEO_BBOX[0] &&
        r.longitude <= ALPS_GEO_BBOX[2] &&
        r.latitude >= ALPS_GEO_BBOX[1] &&
        r.latitude <= ALPS_GEO_BBOX[3];
      return inBbox || ALPINE_COUNTRIES.has(r.country_code ?? '');
    })
    .map((r) => ({
      name: r.name,
      admin1: r.admin1,
      countryCode: r.country_code ?? '',
      elevation: r.elevation,
      lng: r.longitude,
      lat: r.latitude,
      featureCode: r.feature_code,
    }));

  // Prioritize peaks/mountains inside the Alpine bbox
  filtered.sort((a, b) => {
    const aPeak = a.featureCode === 'MT' || a.featureCode === 'PK' ? 1 : 0;
    const bPeak = b.featureCode === 'MT' || b.featureCode === 'PK' ? 1 : 0;
    if (aPeak !== bPeak) return bPeak - aPeak;
    return (b.elevation ?? 0) - (a.elevation ?? 0);
  });

  return filtered.slice(0, 7);
}

/** A hut of the tour list, found as the hut and not as its tour. */
export interface ListedHut {
  name: string;
  lat: number;
  lng: number;
  elevationM: number;
}

/** Positions of the same hut from two sources differ by less. */
const SAME_HUT_KM = 0.3;

/** The huts of the tour list and all others of the Alps, each once. */
async function searchHuts(query: string, listed: ListedHut[]): Promise<SearchSuggestion[]> {
  // Without the bundled list the other results still show
  const mapped = await searchGoals(query, undefined, 'hut').catch(() => []);
  const found: SearchSuggestion[] = [];
  const add = (hut: ListedHut, score: number, region?: string) => {
    if (score <= 0 || found.some((f) => haversineKm(f.lat!, f.lng!, hut.lat, hut.lng) <= SAME_HUT_KM)) return;
    found.push({
      id: `hut-${hut.lat.toFixed(4)}-${hut.lng.toFixed(4)}`,
      name: hut.name,
      subtitle: ['Hut', region, hut.elevationM > 0 && `${Math.round(hut.elevationM)} m`].filter(Boolean).join(' · '),
      kind: 'hut',
      lat: hut.lat,
      lng: hut.lng,
      elevationM: hut.elevationM > 0 ? Math.round(hut.elevationM) : undefined,
      score,
    });
  };
  for (const hut of listed) add(hut, fuzzyScore(query, hut.name));
  // A hut found by another name or spelling has no score by its main name
  for (const hut of mapped) add(hut, fuzzyScore(query, hut.name) || 50, hut.subtitle);
  return found;
}

/**
 * Unified search across saved tours, huts, curated Alpine POIs (peaks, huts, cities),
 * and live Open-Meteo Geocoding results. Deduplicates by normalized name + ~5 km
 * proximity and returns the top 10 results sorted by relevance score.
 */
export async function searchUnified(
  query: string,
  tours: SavedTour[],
  listedHuts: ListedHut[] = []
): Promise<SearchSuggestion[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const localResults = searchLocalPoisAndTours(trimmed, tours);
  if (trimmed.length < 2) {
    return localResults.slice(0, 10);
  }

  const [remotePlaces, huts] = await Promise.all([
    // Offline or network error: gracefully fall back to local catalog + saved tours
    searchAlpinePlaces(trimmed).catch((): GeocodeResult[] => []),
    searchHuts(trimmed, listedHuts),
  ]);

  // The position of a mapped hut is the exact one
  const isMapped = (poi: SearchSuggestion) =>
    poi.kind === 'hut' &&
    huts.some((hut) => {
      const km = haversineKm(hut.lat!, hut.lng!, poi.lat!, poi.lng!);
      return km <= SAME_HUT_KM || (km <= 5 && normalizeText(hut.name) === normalizeText(poi.name));
    });
  const combined: SearchSuggestion[] = [...huts, ...localResults.filter((r) => !isMapped(r))];

  for (const place of remotePlaces) {
    const normName = normalizeText(place.name);
    const isDuplicate = combined.some((existing) => {
      if (existing.kind === 'tour') return false;
      if (normalizeText(existing.name) !== normName) return false;
      if (existing.lat == null || existing.lng == null) return false;
      return haversineKm(existing.lat, existing.lng, place.lat, place.lng) <= 5;
    });
    if (isDuplicate) continue;

    const kind: 'peak' | 'city' =
      place.featureCode && PEAK_FEATURE_CODES.has(place.featureCode) ? 'peak' : 'city';
    const rawScore = fuzzyScore(trimmed, place.name);
    // Slightly discount remote results vs curated local entries on exact ties
    const score = (rawScore > 0 ? rawScore : 38) * 0.94;

    const subtitleParts: string[] = [kind === 'peak' ? 'Peak' : 'Town'];
    if (place.admin1 && place.countryCode) {
      subtitleParts.push(`${place.admin1}, ${place.countryCode}`);
    } else if (place.admin1 || place.countryCode) {
      subtitleParts.push(place.admin1 || place.countryCode);
    }
    if (place.elevation != null && Number.isFinite(place.elevation)) {
      subtitleParts.push(`${Math.round(place.elevation)} m`);
    }

    combined.push({
      id: `geo-${normName}-${place.lat.toFixed(3)}-${place.lng.toFixed(3)}`,
      name: place.name,
      subtitle: subtitleParts.join(' · '),
      kind,
      lat: place.lat,
      lng: place.lng,
      elevationM:
        place.elevation != null && Number.isFinite(place.elevation)
          ? Math.round(place.elevation)
          : undefined,
      score,
    });
  }

  combined.sort((a, b) => {
    if (Math.abs(b.score - a.score) > 0.01) return b.score - a.score;
    const elevDiff = (b.elevationM ?? 0) - (a.elevationM ?? 0);
    if (elevDiff !== 0) return elevDiff;
    return a.name.localeCompare(b.name);
  });

  return combined.slice(0, 10);
}
