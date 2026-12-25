import { ALPS_GEO_BBOX, ALPINE_COUNTRIES } from '../config/alps';
import type { GeocodeResult } from '../types';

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
