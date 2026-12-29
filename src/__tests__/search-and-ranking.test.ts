import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  ALPS_POIS,
  fuzzyScore,
  normalizeText,
  searchLocalPoisAndTours,
} from '../data/alps-poi';
import { searchUnified } from '../data/geocoder';
import {
  addFavorite,
  deleteTour,
  isFavorite,
  loadFavorites,
  loadSavedTours,
  loadSettings,
  removeFavorite,
  upsertTour,
} from '../data/storage';
import {
  filterToursByAttributes,
  rankToursByConditions,
  type TourConditionInput,
} from '../tour/ranking';
import {
  computeTileListForBbox,
  getOfflineCacheStats,
  MAX_OFFLINE_TILES,
  registerOfflineSw,
} from '../data/offline-cache';
import { ALL_TOUR_ATTRIBUTES } from '../config/alps';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Alps POI Catalog & Fuzzy Search', () => {
  it('contains a rich curated catalog of ~100-130 Alpine peaks, huts, and cities', () => {
    expect(ALPS_POIS.length).toBeGreaterThanOrEqual(100);
    expect(ALPS_POIS.length).toBeLessThanOrEqual(135);

    const kinds = new Set(ALPS_POIS.map((p) => p.kind));
    expect(kinds).toEqual(new Set(['peak', 'hut', 'city']));
  });

  it('normalizes umlauts, eszett, and French/Italian diacritics', () => {
    expect(normalizeText('Großglockner')).toBe('grossglockner');
    expect(normalizeText('Pfeishütte')).toBe('pfeishutte');
    expect(normalizeText('Mönchsjochhütte')).toBe('monchsjochhutte');
    expect(normalizeText('Refuge du Goûter')).toBe('refuge du gouter');
    expect(normalizeText('Barre des Écrins')).toBe('barre des ecrins');
  });

  it('scores exact > prefix > word-boundary > substring > typo', () => {
    const exact = fuzzyScore('Zugspitze', 'Zugspitze');
    const prefix = fuzzyScore('Zugs', 'Zugspitze');
    const wordBoundary = fuzzyScore('Bernina', 'Piz Bernina');
    const substring = fuzzyScore('spitze', 'Zugspitze');
    const typo = fuzzyScore('Zugspize', 'Zugspitze');
    const noMatch = fuzzyScore('Everest', 'Zugspitze');

    expect(exact).toBeGreaterThan(prefix);
    expect(prefix).toBeGreaterThan(wordBoundary);
    expect(wordBoundary).toBeGreaterThan(substring);
    expect(substring).toBeGreaterThan(typo);
    expect(typo).toBeGreaterThan(0);
    expect(noMatch).toBe(0);
  });

  it('finds peaks, huts, cities, and saved tours with diacritic-insensitive queries', () => {
    const tours = loadSavedTours();

    const hutRes = searchLocalPoisAndTours('Pfeishutte', tours);
    expect(hutRes.some((r) => r.kind === 'hut' && r.name === 'Pfeishütte')).toBe(true);
    expect(hutRes.some((r) => r.kind === 'tour' && r.name.includes('Pfeishütte'))).toBe(true);

    const peakRes = searchLocalPoisAndTours('Grossglockner', tours);
    expect(peakRes[0].name).toBe('Großglockner');
    expect(peakRes[0].kind).toBe('peak');

    const cityRes = searchLocalPoisAndTours('Aachensee', tours);
    expect(cityRes.some((r) => r.kind === 'city' && r.name === 'Achensee')).toBe(true);
    expect(cityRes.some((r) => r.kind === 'tour' && r.name.includes('Aachensee'))).toBe(true);

    const zillertalRes = searchLocalPoisAndTours('Zillertal', tours);
    expect(zillertalRes.some((r) => r.kind === 'city' && r.name === 'Mayrhofen')).toBe(true);
    expect(zillertalRes.some((r) => r.kind === 'tour')).toBe(true);
  });

  it('deduplicates Open-Meteo geocoding results within ~5 km and falls back offline', async () => {
    const tours = loadSavedTours();

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          results: [
            // Duplicate of Innsbruck (< 1 km away)
            {
              name: 'Innsbruck',
              admin1: 'Tyrol',
              country_code: 'AT',
              elevation: 574,
              latitude: 47.2695,
              longitude: 11.4045,
              feature_code: 'PPLA',
            },
            // Distinct Alpine peak not in local catalog
            {
              name: 'Innsbrucker Spitz',
              admin1: 'Tyrol',
              country_code: 'AT',
              elevation: 2640,
              latitude: 47.15,
              longitude: 11.35,
              feature_code: 'PK',
            },
          ],
        }),
      })
    );

    const results = await searchUnified('Innsbruck', tours);
    expect(results.length).toBeLessThanOrEqual(10);
    const innsbruckCities = results.filter(
      (r) => r.kind === 'city' && normalizeText(r.name) === 'innsbruck'
    );
    expect(innsbruckCities.length).toBe(1);
    expect(results.some((r) => r.name === 'Innsbrucker Spitz' && r.kind === 'peak')).toBe(true);

    // Offline fallback
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const offlineResults = await searchUnified('Zugspitze', tours);
    expect(offlineResults.length).toBeGreaterThan(0);
    expect(offlineResults[0].name).toBe('Zugspitze');
  });
});

describe('Storage Defaults (Favorites, Seed Tours, Settings)', () => {
  it('seeds the exact 5 spec favorites and supports add/remove/isFavorite', () => {
    const favorites = loadFavorites();
    expect(favorites.map((f) => f.name)).toEqual([
      'Innsbruck',
      'Zugspitze',
      'Aachensee',
      'Zillertal',
      'Kitzsteinhorn',
    ]);

    expect(isFavorite(47.2692, 11.4041, favorites)).toBe(true);
    expect(isFavorite(46.0207, 7.7491, favorites)).toBe(false);

    const added = addFavorite(
      {
        id: 'fav-zermatt',
        name: 'Zermatt',
        lat: 46.0207,
        lng: 7.7491,
        zoom: 12,
        country: 'CH',
        elevationM: 1608,
        category: 'city',
      },
      favorites
    );
    expect(added.length).toBe(6);
    expect(isFavorite(46.0207, 7.7491, added)).toBe(true);

    const removed = removeFavorite('fav-zermatt', added);
    expect(removed.length).toBe(5);
  });

  it('seeds 5 realistic Alpine tours covering all 5 attributes with GPX 1.1', () => {
    const tours = loadSavedTours();
    expect(tours.length).toBe(5);

    const coveredAttributes = new Set(tours.flatMap((t) => t.attributes));
    for (const attr of ALL_TOUR_ATTRIBUTES) {
      expect(coveredAttributes.has(attr)).toBe(true);
    }

    for (const tour of tours) {
      expect(tour.waypoints.length).toBeGreaterThanOrEqual(4);
      expect(tour.gpxXml).toContain('<gpx version="1.1"');
      expect(tour.gpxXml).toContain('<trkpt');
    }

    const updated = upsertTour(
      {
        id: 'custom-tour-1',
        name: 'Stubai Glacier Ridge',
        region: 'Stubai',
        attributes: ['ski', 'bivy'],
        waypoints: [
          { id: 'w1', lng: 11.14, lat: 47.0, elevation: 2308, slopeDeg: 20 },
          { id: 'w2', lng: 11.15, lat: 46.97, elevation: 3200, slopeDeg: 30 },
        ],
        createdAt: Date.now(),
      },
      tours
    );
    expect(updated.length).toBe(6);
    expect(updated[0].gpxXml).toContain('<gpx version="1.1"');

    const afterDelete = deleteTour('custom-tour-1', updated);
    expect(afterDelete.length).toBe(5);
  });

  it('returns default settings safely when localStorage is unavailable', () => {
    const settings = loadSettings();
    expect(settings.seasonOverride).toBeNull();
    expect(settings.is3D).toBe(true);
  });
});

describe('Tour Attribute Filtering & Condition-Based Ranking', () => {
  it('filters tours with AND semantics and returns all when no attributes selected', () => {
    const tours = loadSavedTours();
    expect(filterToursByAttributes(tours, []).length).toBe(5);
    expect(filterToursByAttributes(tours, ['ski']).length).toBe(2);
    expect(filterToursByAttributes(tours, ['hike', 'lake']).length).toBe(2);
    expect(filterToursByAttributes(tours, ['hike', 'lake', 'bivy']).length).toBe(1);
    expect(filterToursByAttributes(tours, ['ski', 'bivy']).length).toBe(0);
  });

  it('ranks summer tours by low precip, low wind, cloud clearance & inversion bonus', () => {
    const tours = loadSavedTours().slice(0, 3);
    const samples: Record<string, TourConditionInput> = {
      // Stormy, heavy rain & strong wind
      [tours[0].id]: {
        summitElevM: 2269,
        precipMm: 6.5,
        windKmh: 58,
        cloudPct: 95,
        cloudAltitudeM: 2200,
        tempC: 3,
      },
      // Clouds below summit (inversion bonus!) + calm & dry
      [tours[1].id]: {
        summitElevM: 2299,
        precipMm: 0,
        windKmh: 10,
        cloudPct: 50,
        cloudAltitudeM: 1600,
        tempC: 14,
      },
      // Mild overcast & breezy
      [tours[2].id]: {
        summitElevM: 2389,
        precipMm: 0.8,
        windKmh: 32,
        cloudPct: 75,
        cloudAltitudeM: 3200,
        tempC: 10,
      },
    };

    const ranked = rankToursByConditions(tours, 'summer', (t) => samples[t.id]);
    expect(ranked[0].tour.id).toBe(tours[1].id);
    expect(ranked[0].evaluation.grade).toBe('Excellent');
    expect(ranked[0].evaluation.summary).toContain('Above cloud deck');

    expect(ranked[1].tour.id).toBe(tours[2].id);

    expect(ranked[2].tour.id).toBe(tours[0].id);
    expect(ranked[2].evaluation.grade).toBe('Poor');
    expect(ranked[2].evaluation.warnings.some((w) => w.includes('Strong wind'))).toBe(true);
    expect(ranked[2].evaluation.warnings.some((w) => w.includes('Heavy rain'))).toBe(true);
  });

  it('ranks winter tours by avalanche danger, SLABS exposure, snowpack, and wind', () => {
    const tours = loadSavedTours().slice(0, 3);
    const samples: Record<string, TourConditionInput> = {
      // High avalanche danger DL 4 + high SLABS
      [tours[0].id]: {
        summitElevM: 2269,
        dangerLevel: 4,
        slabsExposure: 0.85,
        snowDepthCm: 120,
        snowQuality: 80,
        windKmh: 25,
        precipMm: 0,
      },
      // Ideal winter ski day: DL 1, low SLABS, deep fresh powder
      [tours[1].id]: {
        summitElevM: 2299,
        dangerLevel: 1,
        slabsExposure: 0.15,
        snowDepthCm: 110,
        snowQuality: 90,
        windKmh: 8,
        precipMm: 0,
      },
      // Moderate DL 3 + thin snowpack
      [tours[2].id]: {
        summitElevM: 2389,
        dangerLevel: 3,
        slabsExposure: 0.45,
        snowDepthCm: 20,
        snowQuality: 40,
        windKmh: 22,
        precipMm: 0.5,
      },
    };

    const ranked = rankToursByConditions(tours, 'winter', (t) => samples[t.id]);
    expect(ranked[0].tour.id).toBe(tours[1].id);
    expect(ranked[0].evaluation.grade).toBe('Excellent');

    expect(ranked[1].tour.id).toBe(tours[2].id);
    expect(ranked[1].evaluation.warnings.some((w) => w.includes('Thin snowpack'))).toBe(true);

    expect(ranked[2].tour.id).toBe(tours[0].id);
    expect(ranked[2].evaluation.grade).toBe('Poor');
    expect(ranked[2].evaluation.warnings.some((w) => w.includes('Avalanche DL 4'))).toBe(true);
  });
});

describe('Offline Cache & Tile List Generation', () => {
  it('computes valid XYZ tile coordinates for a tour bounding box', () => {
    // Small bbox around Innsbruck / Nordkette
    const bbox: [number, number, number, number] = [11.35, 47.25, 11.45, 47.34];
    const tiles = computeTileListForBbox(bbox, [11, 12]);

    expect(tiles.length).toBeGreaterThan(0);
    expect(tiles.length).toBeLessThanOrEqual(MAX_OFFLINE_TILES);
    for (const t of tiles) {
      const maxIdx = 2 ** t.z - 1;
      expect(t.x).toBeGreaterThanOrEqual(0);
      expect(t.x).toBeLessThanOrEqual(maxIdx);
      expect(t.y).toBeGreaterThanOrEqual(0);
      expect(t.y).toBeLessThanOrEqual(maxIdx);
    }
  });

  it('caps large bounding boxes at 120 tiles', () => {
    const wholeAlpsBbox: [number, number, number, number] = [6.0, 45.0, 15.0, 48.0];
    const tiles = computeTileListForBbox(wholeAlpsBbox, [11, 12, 13]);
    expect(tiles.length).toBe(MAX_OFFLINE_TILES);
  });

  it('handles Node environment safely without Cache Storage or ServiceWorker', async () => {
    const stats = await getOfflineCacheStats();
    expect(stats).toEqual({ tileCount: 0, supported: false });

    const registered = await registerOfflineSw('/mountaineering/');
    expect(registered).toBe(false);
  });
});
