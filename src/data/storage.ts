import { DEFAULT_FAVORITES } from '../config/alps';
import type {
  AppSettings,
  FavoriteLocation,
  SavedTour,
  TourAttribute,
  TourRoute,
} from '../types';
import { DEFAULT_PACE } from '../tour/planner';
import exampleTours from './example-tours.json';

export const FAVORITES_STORAGE_KEY = 'mt_favorites_v1';
export const TOURS_STORAGE_KEY = 'mt_tours_v1';
export const SETTINGS_STORAGE_KEY = 'mt_settings_v1';

export const DEFAULT_SETTINGS: AppSettings = {
  seasonOverride: null,
  is3D: true,
  hillshade: true,
  snowlineMask: false,
  windArrows: true,
  distanceScale: false,
  showLocation: false,
  showStations: false,
  showNewSnow: false,
  home: { name: 'Munich', lng: 11.5755, lat: 48.1374 },
  pace: DEFAULT_PACE,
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

type ExampleTour = { line: number[][]; route: TourRoute };

/** Along the trails of OpenStreetMap, as "Create a tour" finds them. */
export function createSeedTours(): SavedTour[] {
  const baseTs = Date.UTC(2025, 0, 15, 8, 0, 0);
  const examples: Array<[id: keyof typeof exampleTours, name: string, region: string, attributes: TourAttribute[]]> = [
    ['seed-nordkette-pfeishuette', 'Nordkette – Pfeishütte Traverse', 'Innsbruck', ['hike', 'hut']],
    ['seed-rofan-hochiss', 'Rofan – Hochiss above Aachensee', 'Aachensee', ['hike', 'lake', 'bivy']],
    ['seed-olpererhuette-schlegeis', 'Olpererhütte – Schlegeis', 'Zillertal', ['hike', 'hut', 'lake']],
    ['seed-kitzsteinhorn-ski', 'Kitzsteinhorn Ski Tour', 'Kitzsteinhorn', ['ski']],
    ['seed-zillertal-berliner-huette', 'Zillertal – Berliner Hütte Ski Route', 'Zillertal', ['ski', 'hut']],
  ];
  return examples.map(([id, name, region, attributes], i) => {
    const { line, route } = exampleTours[id] as ExampleTour;
    const waypoints = line.map(([lng, lat, elevation], k) => ({ id: String(k), lng, lat, elevation, slopeDeg: 0 }));
    return { id, name, region, attributes, waypoints, route, createdAt: baseTs + i * 1000, isSeed: true };
  });
}

/** Examples were once saved with straight lines between a few points. */
function withTrails(tours: SavedTour[]): SavedTour[] {
  if (!tours.some((t) => t.isSeed && !t.route)) return tours;
  const examples = new Map(createSeedTours().map((t) => [t.id, t]));
  return tours.map((t) => (t.isSeed && !t.route ? (examples.get(t.id) ?? t) : t));
}

// === Saved Tours ===

export function loadSavedTours(): SavedTour[] {
  const raw = safeGetItem(TOURS_STORAGE_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      // An empty list stays empty, so the examples can be deleted
      if (Array.isArray(parsed)) {
        return withTrails(parsed as SavedTour[]);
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
  const idx = list.findIndex((t) => t.id === tour.id);
  const updated =
    idx >= 0
      ? list.map((t, i) => (i === idx ? tour : t))
      : [tour, ...list];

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
          pace: { ...DEFAULT_PACE, ...(parsed as Partial<AppSettings>).pace },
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
