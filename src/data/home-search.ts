import { inDriveArea } from '../tour/drive-time';
import type { HomeLocation } from '../types';
import { normalizeText } from './alps-poi';

export interface HomePlace extends HomeLocation {
  /** State and country, to tell places of the same name apart. */
  subtitle: string;
}

interface GeocodeRow {
  name: string;
  admin1?: string;
  country?: string;
  country_code?: string;
  longitude: number;
  latitude: number;
  feature_code?: string;
}

/** For a home search without internet. */
const CITIES: Array<[name: string, lng: number, lat: number, subtitle: string]> = [
  ['München', 11.5755, 48.1374, 'Bayern, Deutschland'],
  ['Augsburg', 10.8978, 48.3705, 'Bayern, Deutschland'],
  ['Nürnberg', 11.0767, 49.4521, 'Bayern, Deutschland'],
  ['Regensburg', 12.1016, 49.0134, 'Bayern, Deutschland'],
  ['Ingolstadt', 11.4258, 48.7651, 'Bayern, Deutschland'],
  ['Rosenheim', 12.1281, 47.8564, 'Bayern, Deutschland'],
  ['Kempten', 10.3171, 47.7267, 'Bayern, Deutschland'],
  ['Garmisch-Partenkirchen', 11.0958, 47.4917, 'Bayern, Deutschland'],
  ['Würzburg', 9.9294, 49.7939, 'Bayern, Deutschland'],
  ['Passau', 13.4319, 48.5667, 'Bayern, Deutschland'],
  ['Stuttgart', 9.1829, 48.7758, 'Baden-Württemberg, Deutschland'],
  ['Ulm', 9.9876, 48.4011, 'Baden-Württemberg, Deutschland'],
  ['Karlsruhe', 8.4037, 49.0069, 'Baden-Württemberg, Deutschland'],
  ['Mannheim', 8.466, 49.4875, 'Baden-Württemberg, Deutschland'],
  ['Freiburg im Breisgau', 7.8494, 47.999, 'Baden-Württemberg, Deutschland'],
  ['Konstanz', 9.1732, 47.6603, 'Baden-Württemberg, Deutschland'],
  ['Wien', 16.3725, 48.2083, 'Wien, Österreich'],
  ['Graz', 15.4395, 47.0707, 'Steiermark, Österreich'],
  ['Linz', 14.2861, 48.3064, 'Oberösterreich, Österreich'],
  ['Salzburg', 13.045, 47.8, 'Salzburg, Österreich'],
  ['Innsbruck', 11.3933, 47.2682, 'Tirol, Österreich'],
  ['Klagenfurt', 14.3054, 46.6247, 'Kärnten, Österreich'],
  ['Villach', 13.8506, 46.6111, 'Kärnten, Österreich'],
  ['Bregenz', 9.7471, 47.5031, 'Vorarlberg, Österreich'],
  ['Zürich', 8.5417, 47.3769, 'Zürich, Schweiz'],
  ['Bern', 7.4474, 46.948, 'Bern, Schweiz'],
  ['Basel', 7.5886, 47.5596, 'Basel-Stadt, Schweiz'],
  ['Genf', 6.1432, 46.2044, 'Genf, Schweiz'],
  ['Lausanne', 6.6323, 46.5197, 'Waadt, Schweiz'],
  ['Luzern', 8.3093, 47.0502, 'Luzern, Schweiz'],
  ['St. Gallen', 9.3767, 47.4245, 'St. Gallen, Schweiz'],
  ['Chur', 9.5329, 46.8499, 'Graubünden, Schweiz'],
  ['Mailand', 9.19, 45.4642, 'Lombardei, Italien'],
  ['Turin', 7.6869, 45.0703, 'Piemont, Italien'],
  ['Bozen', 11.3548, 46.4983, 'Südtirol, Italien'],
  ['Trient', 11.1217, 46.0679, 'Trentino, Italien'],
  ['Verona', 10.9916, 45.4384, 'Venetien, Italien'],
  ['Venedig (Mestre)', 12.2433, 45.4943, 'Venetien, Italien'],
  ['Udine', 13.2346, 46.0626, 'Friaul-Julisch Venetien, Italien'],
  ['Lyon', 4.8357, 45.764, 'Auvergne-Rhône-Alpes, Frankreich'],
  ['Grenoble', 5.7245, 45.1885, 'Auvergne-Rhône-Alpes, Frankreich'],
  ['Straßburg', 7.7521, 48.5734, 'Grand Est, Frankreich'],
  ['Nizza', 7.262, 43.7102, 'Provence-Alpes-Côte d’Azur, Frankreich'],
  ['Ljubljana', 14.5058, 46.0569, 'Slowenien'],
];

const plain = (text: string): string => normalizeText(text.replace(/ß/g, 'ss'));

function searchCities(query: string): HomePlace[] {
  const q = plain(query);
  return CITIES.filter(([name]) => plain(name).includes(q))
    .sort((a, b) => Number(plain(b[0]).startsWith(q)) - Number(plain(a[0]).startsWith(q)))
    .map(([name, lng, lat, subtitle]) => ({ name, lng, lat, subtitle }));
}

/**
 * Towns and postcodes for the home, in the order of the search service. Leaves out places that no
 * drive can start from: pass `DriveTimes.covers` for an exact check, by default the area counts.
 * Without internet, only the largest cities are found.
 */
export async function searchHomePlaces(
  query: string,
  covers: (lng: number, lat: number) => boolean = inDriveArea
): Promise<HomePlace[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];
  let rows: GeocodeRow[];
  try {
    const res = await fetch(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(trimmed)}&count=20&language=de&format=json`
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    rows = ((await res.json()) as { results?: GeocodeRow[] }).results ?? [];
  } catch {
    return searchCities(trimmed).filter((p) => covers(p.lng, p.lat));
  }
  return rows
    .filter((r) => (r.feature_code ?? '').startsWith('PPL') && covers(r.longitude, r.latitude))
    .map((r) => ({
      name: r.name,
      lng: r.longitude,
      lat: r.latitude,
      subtitle: [r.admin1, r.country ?? r.country_code].filter((s) => s && s !== r.name).join(', '),
    }))
    .slice(0, 8);
}
