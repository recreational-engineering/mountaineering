import { DEFAULT_FAVORITES } from '../config/alps';
import type {
  AppSettings,
  FavoriteLocation,
  SavedTour,
  TourWaypoint,
} from '../types';
import { exportTourToGpx } from './gpx';

export const FAVORITES_STORAGE_KEY = 'mt_favorites_v1';
export const TOURS_STORAGE_KEY = 'mt_tours_v1';
export const SETTINGS_STORAGE_KEY = 'mt_settings_v1';

export const DEFAULT_SETTINGS: AppSettings = {
  seasonOverride: null,
  is3D: true,
  hillshade: true,
  snowlineMask: false,
  windArrows: true,
  showScale: false,
  showLocation: false,
  showStations: false,
  home: { name: 'Munich', lng: 11.5755, lat: 48.1374 },
};

function safeGetItem(key: string): string | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Whether it was stored. */
function safeSetItem(key: string, value: string): boolean {
  if (typeof localStorage === 'undefined') return false;
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    // Storage is full, or private mode
    return false;
  }
}

function approxDistanceKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = (lat2 - lat1) * 111.32;
  const meanLatRad = (((lat1 + lat2) / 2) * Math.PI) / 180;
  const dLng = (lng2 - lng1) * 111.32 * Math.cos(meanLatRad);
  return Math.hypot(dLat, dLng);
}

// === Favorites ===

export function loadFavorites(): FavoriteLocation[] {
  const raw = safeGetItem(FAVORITES_STORAGE_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed as FavoriteLocation[];
      }
    } catch {
      // Fall back to default favorites
    }
  }
  return DEFAULT_FAVORITES.map((f) => ({ ...f }));
}

export function saveFavorites(favorites: FavoriteLocation[]): void {
  safeSetItem(FAVORITES_STORAGE_KEY, JSON.stringify(favorites));
}

export function isFavorite(
  lat: number,
  lng: number,
  favorites: FavoriteLocation[]
): boolean {
  return favorites.some((f) => approxDistanceKm(lat, lng, f.lat, f.lng) <= 0.8);
}

export function addFavorite(
  fav: FavoriteLocation,
  current?: FavoriteLocation[]
): FavoriteLocation[] {
  const list = current ? [...current] : loadFavorites();
  const exists = list.some(
    (item) =>
      item.id === fav.id || approxDistanceKm(item.lat, item.lng, fav.lat, fav.lng) <= 0.5
  );
  if (exists) {
    return list;
  }
  const updated = [...list, fav];
  saveFavorites(updated);
  return updated;
}

export function removeFavorite(
  id: string,
  current?: FavoriteLocation[]
): FavoriteLocation[] {
  const list = current ? [...current] : loadFavorites();
  const updated = list.filter((item) => item.id !== id);
  saveFavorites(updated);
  return updated;
}

// === Seed Saved Tours ===

function buildSeedTour(
  id: string,
  name: string,
  region: string,
  attributes: SavedTour['attributes'],
  waypoints: TourWaypoint[],
  createdAt: number
): SavedTour {
  return {
    id,
    name,
    region,
    attributes,
    waypoints,
    gpxXml: exportTourToGpx(waypoints, name),
    createdAt,
    isSeed: true,
  };
}

export function createSeedTours(): SavedTour[] {
  const baseTs = Date.UTC(2025, 0, 15, 8, 0, 0);

  return [
    buildSeedTour(
      'seed-nordkette-pfeishuette',
      'Nordkette – Pfeishütte Traverse',
      'Innsbruck',
      ['hike', 'hut'],
      [
        { id: 'np-1', lng: 11.3836, lat: 47.3064, elevation: 1905, slopeDeg: 18, label: 'Seegrube' },
        { id: 'np-2', lng: 11.3842, lat: 47.3133, elevation: 2269, slopeDeg: 26, label: 'Hafelekar' },
        { id: 'np-3', lng: 11.3965, lat: 47.3178, elevation: 2215, slopeDeg: 28, label: 'Goetheweg' },
        { id: 'np-4', lng: 11.4092, lat: 47.3219, elevation: 2150, slopeDeg: 24, label: 'Mandlscharte' },
        { id: 'np-5', lng: 11.4189, lat: 47.3267, elevation: 1922, slopeDeg: 16, label: 'Pfeishütte' },
      ],
      baseTs
    ),
    buildSeedTour(
      'seed-rofan-hochiss',
      'Rofan – Hochiss above Aachensee',
      'Aachensee',
      ['hike', 'lake', 'bivy'],
      [
        { id: 'rh-1', lng: 11.7517, lat: 47.4203, elevation: 955, slopeDeg: 14, label: 'Maurach / Aachensee' },
        { id: 'rh-2', lng: 11.7611, lat: 47.4419, elevation: 1831, slopeDeg: 22, label: 'Erfurter Hütte' },
        { id: 'rh-3', lng: 11.7667, lat: 47.445, elevation: 1840, slopeDeg: 15, label: 'Mauritzalm' },
        { id: 'rh-4', lng: 11.7714, lat: 47.4525, elevation: 2120, slopeDeg: 29, label: 'Spieljoch Saddle' },
        { id: 'rh-5', lng: 11.77, lat: 47.4572, elevation: 2299, slopeDeg: 31, label: 'Hochiss Summit' },
      ],
      baseTs + 1000
    ),
    buildSeedTour(
      'seed-olpererhuette-schlegeis',
      'Olpererhütte – Schlegeis',
      'Zillertal',
      ['hike', 'hut', 'lake'],
      [
        { id: 'os-1', lng: 11.7031, lat: 47.0372, elevation: 1782, slopeDeg: 12, label: 'Schlegeis Reservoir' },
        { id: 'os-2', lng: 11.6994, lat: 47.0419, elevation: 2045, slopeDeg: 24, label: 'Riepenbach Trail' },
        { id: 'os-3', lng: 11.6961, lat: 47.0453, elevation: 2260, slopeDeg: 27, label: 'Suspension Bridge' },
        { id: 'os-4', lng: 11.6939, lat: 47.0472, elevation: 2389, slopeDeg: 18, label: 'Olpererhütte' },
      ],
      baseTs + 2000
    ),
    buildSeedTour(
      'seed-kitzsteinhorn-ski',
      'Kitzsteinhorn Ski Tour',
      'Kitzsteinhorn',
      ['ski'],
      [
        { id: 'ks-1', lng: 12.6908, lat: 47.2064, elevation: 2295, slopeDeg: 22, label: 'Krefelder Hütte' },
        { id: 'ks-2', lng: 12.6894, lat: 47.2008, elevation: 2450, slopeDeg: 25, label: 'Alpincenter' },
        { id: 'ks-3', lng: 12.6886, lat: 47.1947, elevation: 2780, slopeDeg: 29, label: 'Schmiedingerkees' },
        { id: 'ks-4', lng: 12.6881, lat: 47.1903, elevation: 3029, slopeDeg: 32, label: 'Gipfelwelt 3000' },
        { id: 'ks-5', lng: 12.6875, lat: 47.1881, elevation: 3203, slopeDeg: 35, label: 'Kitzsteinhorn Summit' },
      ],
      baseTs + 3000
    ),
    buildSeedTour(
      'seed-zillertal-berliner-huette',
      'Zillertal – Berliner Hütte Ski Route',
      'Zillertal',
      ['ski', 'hut'],
      [
        { id: 'zb-1', lng: 11.7908, lat: 47.0819, elevation: 1255, slopeDeg: 12, label: 'Breitlahner' },
        { id: 'zb-2', lng: 11.7972, lat: 47.0628, elevation: 1495, slopeDeg: 16, label: 'Klausenalm' },
        { id: 'zb-3', lng: 11.8031, lat: 47.0458, elevation: 1685, slopeDeg: 20, label: 'Grawandhütte' },
        { id: 'zb-4', lng: 11.8078, lat: 47.0339, elevation: 1858, slopeDeg: 24, label: 'Alpenrose' },
        { id: 'zb-5', lng: 11.8128, lat: 47.0247, elevation: 2042, slopeDeg: 27, label: 'Berliner Hütte' },
      ],
      baseTs + 4000
    ),
  ];
}

// === Saved Tours ===

export function loadSavedTours(): SavedTour[] {
  const raw = safeGetItem(TOURS_STORAGE_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      // An empty list stays empty, so the examples can be deleted
      if (Array.isArray(parsed)) {
        return parsed as SavedTour[];
      }
    } catch {
      // Fall back to seed tours
    }
  }
  return createSeedTours();
}

/** False when the browser has no room for them. */
export function saveTours(tours: SavedTour[]): boolean {
  return safeSetItem(TOURS_STORAGE_KEY, JSON.stringify(tours));
}

export function upsertTour(
  tour: SavedTour,
  current?: SavedTour[]
): SavedTour[] {
  const list = current ? [...current] : loadSavedTours();
  const normalizedTour: SavedTour = {
    ...tour,
    // Built again for an export, because storage in the browser is small
    gpxXml:
      tour.gpxXml ??
      (!tour.route && !tour.way && tour.waypoints.length > 0
        ? exportTourToGpx(tour.waypoints, tour.name)
        : undefined),
  };

  const idx = list.findIndex((t) => t.id === normalizedTour.id);
  const updated =
    idx >= 0
      ? list.map((t, i) => (i === idx ? normalizedTour : t))
      : [normalizedTour, ...list];

  saveTours(updated);
  return updated;
}

export function deleteTour(
  id: string,
  current?: SavedTour[]
): SavedTour[] {
  const list = current ? [...current] : loadSavedTours();
  const updated = list.filter((t) => t.id !== id);
  saveTours(updated);
  return updated;
}

// === Settings ===

export function loadSettings(): AppSettings {
  const raw = safeGetItem(SETTINGS_STORAGE_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return {
          ...DEFAULT_SETTINGS,
          ...(parsed as Partial<AppSettings>),
        };
      }
    } catch {
      // Fall back to defaults
    }
  }
  return { ...DEFAULT_SETTINGS };
}

export function saveSettings(settings: AppSettings): void {
  safeSetItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
}
