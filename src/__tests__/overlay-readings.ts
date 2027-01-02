// @ts-expect-error The app has no Node.js types
import { readFileSync } from 'node:fs';
import { GeoJSONVT } from '@maplibre/geojson-vt';
import { vi } from 'vitest';
import { AvalancheService } from '../data/avalanche';
import { CloudForecastStore } from '../data/cloud-forecast';
import { renderCloudTileRgba } from '../data/cloud-overlay';
import { lngLatToTilePixel, tileYToLat } from '../data/dem';
import type { ForecastFiles } from '../data/forecast-files';
import { drawSlabsTile, padElevations, slabsMeshForTile } from '../data/slabs-tile';
import { renderSlopeTile, SLOPE_MAX_ZOOM } from '../data/slope-field';
import { loadTerrainWindow, SURFACE_MAX_ZOOM, buildSurfaceDay, surfaceValueAt } from '../data/surface-tile';
import { SURFACE_LAYERS, SurfaceWeatherStore, type SurfaceLayerId } from '../data/surface-weather';
import { PlaceStore, type Zone } from '../data/places';
import { seenSnowAt, SNOW_MAP_MAX_ZOOM, SNOW_TILE_SIZE } from '../data/snow-map';
import { sliderTimeToUtc, sunPointAt } from '../data/sun';
import { ShadowTerrainLoader, SUN_MAX_ZOOM, SUN_TILE_SIZE, sunShareOfPixel } from '../data/sun-shadow';
import type { LayerId, SlabsRegionSummary } from '../types';
import { recordedSnowMap } from './snow-fixtures';
import { forecastCheck, readSpots, recordedFiles, spotsAround, terrainAt, type Place } from './overlay-fixtures';

/** The app's data behind all overlays, as it is after a visit to the page. */
export interface Session {
  files: ForecastFiles;
  surface: SurfaceWeatherStore;
  clouds: CloudForecastStore;
  avalanche: AvalancheService;
  regions: SlabsRegionSummary[];
}

/** Made up, for a copy of the forecast that was recorded without access to the bulletins. */
const sample = (regionID: string, high: string, low: string) => ({
  regions: [{ regionID, name: regionID }],
  dangerRatings: [
    { mainValue: high, elevation: { lowerBound: '2000' }, validTimePeriod: 'all_day' },
    { mainValue: low, elevation: { upperBound: '2000' }, validTimePeriod: 'all_day' },
  ],
  avalancheProblems: [{ problemType: 'wind_slab', aspects: ['N', 'NE', 'E', 'NW'], elevation: { lowerBound: '2000' } }],
});
const SAMPLES: Record<string, unknown[]> = {
  'DE-BY': [sample('DE-BY-30', 'moderate', 'low')],
  'AT-07': [sample('AT-07-14-04', 'considerable', 'moderate'), sample('AT-07-04-02', 'moderate', 'low')],
  'AT-05': [sample('AT-05-10', 'considerable', 'moderate')],
  CH: [sample('CH-4222', 'high', 'considerable')],
};

/** Untouched bulletins by region group, as the providers publish them. */
export const bulletins: Record<string, unknown[]> = { ...SAMPLES, ...forecastCheck.bulletins };

/** A fresh visit to the page with the recorded forecast, terrain and bulletins. */
export async function startSession(): Promise<Session> {
  vi.stubGlobal('fetch', async (url: string) => {
    const group = /eaws_bulletins\/.*\/\d{4}-\d\d-\d\d-(.+)\.json$/.exec(url)?.[1];
    if (!group || !bulletins[group]) return new Response('', { status: 404 });
    return new Response(JSON.stringify({ bulletins: bulletins[group] }));
  });
  const files = recordedFiles();
  const avalanche = new AvalancheService();
  await avalanche.load();
  return {
    files,
    surface: new SurfaceWeatherStore(files),
    clouds: new CloudForecastStore(files),
    avalanche,
    regions: avalanche.getSlabsRegionSummaries(),
  };
}

const snowMap = recordedSnowMap();

export const bundled = <T>(name: string) =>
  JSON.parse(readFileSync(`public/places/${name}.json`, 'utf8')) as T[];
export const zoneStore = new PlaceStore();
zoneStore.zones = [...bundled<Zone>('zones'), ...bundled<Zone>('reserves')];
/** The same cutting and simplification as in MapLibre's GeoJSON sources. */
const zoneTiles = new GeoJSONVT(zoneStore.zoneFeatures(forecastCheck.date) as never, {
  maxZoom: 18,
  extent: 8192,
  buffer: 2048,
  tolerance: 6,
});

/** Even-odd rule over all rings, so that holes stay out. */
function isInShape(rings: Array<Array<[number, number]>>, x: number, y: number): boolean {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [[xi, yi], [xj, yj]] = [ring[i], ring[j]];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

/** Width and height of the map in pixels. */
export const SCREENS = { desktop: [1440, 900], phone: [390, 844] } as const;
export type Screen = keyof typeof SCREENS;

export function viewBbox(place: Place, zoom: number, screen: Screen): [number, number, number, number] {
  const perPixel = 360 / (512 * 2 ** zoom);
  const [w, h] = SCREENS[screen].map((px) => (px * perPixel) / 2);
  return [place.lng - w, place.lat - h * 0.68, place.lng + w, place.lat + h * 0.68];
}

/** What the app loads when the map comes to rest at a zoom. */
export async function moveTo(s: Session, place: Place, zoom: number, screen: Screen): Promise<void> {
  const center: [number, number] = [place.lng, place.lat];
  await s.surface.ensureView(viewBbox(place, zoom, screen), center, zoom, [forecastCheck.date]);
  await s.clouds.ensureView(center, zoom, [forecastCheck.date]);
}

const timeAt = (hour: number) => `${forecastCheck.date}T${String(hour).padStart(2, '0')}:00`;
type Reader = (s: Session, place: Place, zoom: number, spots: Array<[number, number]>, hour: number) => Promise<number[]>;

const surface =
  (layer: SurfaceLayerId): Reader =>
  (s, place, zoom, spots, hour) => {
    const z = Math.min(SURFACE_MAX_ZOOM, zoom + 1);
    return readSpots(spots, z, 256, async (x, y) => {
      const terrain = await loadTerrainWindow(layer, z, x, y, terrainAt(place.name));
      const day = buildSurfaceDay({ layer, z, x, y, date: forecastCheck.date, store: s.surface });
      return (px, py) => surfaceValueAt(day, terrain, hour, px, py);
    });
  };

/**
 * Reads what each overlay draws at some spots at a map zoom, through the code that draws it. The
 * type requires an entry for every overlay of the app, so a new one cannot skip these checks.
 */
export const READERS: Record<LayerId, Reader> = {
  ...(Object.fromEntries(SURFACE_LAYERS.map((id) => [id, surface(id)])) as Record<SurfaceLayerId, Reader>),
  /** Share of the sun that is seen past the mountains, 0 to 1. */
  sun: async (_, place, zoom, spots, hour) => {
    const z = Math.min(SUN_MAX_ZOOM, zoom + 1);
    const loader = new ShadowTerrainLoader(terrainAt(place.name));
    const sun = sunPointAt(sliderTimeToUtc(forecastCheck.date, hour));
    return readSpots(spots, z, SUN_TILE_SIZE, async (x, y) => {
      const terrain = await loader.load(z, x, y);
      return (px, py) => sunShareOfPixel(terrain, px, py, sun);
    });
  },
  /** 1 below a cloud, 0 elsewhere. */
  cloud: (s, place, zoom, spots, hour) => {
    const z = zoom + 1;
    const field = s.clouds.getField(null, timeAt(hour));
    return readSpots(spots, z, 256, async (x, y) => {
      const terrain = await loadTerrainWindow('temp', z, x, y, terrainAt(place.name));
      const { rgba } = renderCloudTileRgba({ field, z, x, y, tileSize: 256, groundM: terrain!.elevations });
      return (px, py) => Number(rgba[(py * 256 + px) * 4] > rgba[(py * 256 + px) * 4 + 1]);
    });
  },
  /** Degrees. */
  slope: (_, place, zoom, spots) => {
    const z = Math.min(SLOPE_MAX_ZOOM, zoom + 1);
    const size = z === SLOPE_MAX_ZOOM ? 512 : 256;
    return readSpots(spots, z, size, async (x, y) => {
      const dem = await terrainAt(place.name)(z, x, y);
      const { degrees } = renderSlopeTile(dem.elevations, dem.size, z, y);
      return (px, py) => degrees[py * size + px];
    });
  },
  /** Exposure score, 0 to 1. */
  'avalanche-detail': (s, place, zoom, spots) => {
    const z = Math.min(SLOPE_MAX_ZOOM, zoom + 1);
    return readSpots(spots, z, 256, async (x, y) => {
      const dem = await terrainAt(place.name)(z, x, y);
      const mesh = slabsMeshForTile(s.regions, 'am', z, x, y);
      const tile = mesh && drawSlabsTile(mesh, padElevations(dem), z, x, y, null);
      return (px, py) => (tile ? tile.scores[py * 256 + px] : 0);
    });
  },
  /** 1 snow, 0 bare ground, between them where the ground is hidden. */
  'satellite-snow': (_, __, zoom, spots) => {
    const z = Math.min(SNOW_MAP_MAX_ZOOM, zoom);
    return readSpots(spots, z, SNOW_TILE_SIZE, async (x, y) => {
      const tile = await snowMap.loadTile(z, x, y);
      return (px, py) => Number((tile && seenSnowAt(tile, px, py))?.hasSnow ?? 0.5);
    });
  },
  /** Share of the ground in a closed area of any kind, as the map cuts them into tiles. */
  zones: (_, __, zoom, spots) => {
    const z = Math.min(18, zoom);
    return readSpots(spots, z, 512, async (x, y) => {
      const rings = zoneTiles.getTile(z, x, y)?.features.map((f) => f.geometry as Array<Array<[number, number]>>) ?? [];
      return (px, py) => Number(rings.some((shape) => isInShape(shape, (px + 0.5) * 16, (py + 0.5) * 16)));
    });
  },
  /** Danger level. The map draws these areas as shapes, which have no zoom steps. */
  'avalanche-official': async (s, _, __, spots) =>
    spots.map(([lng, lat]) => s.avalanche.lookupAtPoint(lng, lat)?.maxLevel ?? 0),
};
export const OVERLAYS = Object.keys(READERS) as LayerId[];

export const readOverlay = (id: LayerId, s: Session, place: Place, zoom: number, hour = 12, halfM = 400) =>
  READERS[id](s, place, zoom, spotsAround(place, halfM), hour);

/**
 * Mean in full detail over the whole pixels that `readOverlay` reads at a zoom. Zoomed out, a pixel is up to half
 * as wide as the square around the place, so these pixels also show ground outside of it, such as the slopes
 * below a summit. That is no fault of the map, so the comparison must cover the same ground.
 * Read at zoom 12, because the recorded terrain of closer zooms ends before the outermost pixels.
 */
export async function meanBelowPixels(id: LayerId, s: Session, place: Place, zoom: number, hour = 12, halfM = 400): Promise<number> {
  const perEdge = 4;
  const z = zoom + 1;
  const pixels = new Map<string, { spots: Array<[number, number]>; count: number }>();
  for (const [lng, lat] of spotsAround(place, halfM)) {
    const { x, y, px, py } = lngLatToTilePixel(lng, lat, z, 256);
    const key = `${x}/${y}/${px}/${py}`;
    if (!pixels.has(key)) {
      const spots = Array.from({ length: perEdge ** 2 }, (_, i): [number, number] => [
        ((x + (px + ((i % perEdge) + 0.5) / perEdge) / 256) / 2 ** z) * 360 - 180,
        tileYToLat(y + (py + (Math.floor(i / perEdge) + 0.5) / perEdge) / 256, z),
      ]);
      pixels.set(key, { spots, count: 0 });
    }
    pixels.get(key)!.count++;
  }
  const list = [...pixels.values()];
  const values = await READERS[id](s, place, 12, list.flatMap((p) => p.spots), hour);
  const weighted = values.reduce((sum, v, i) => sum + v * list[Math.floor(i / perEdge ** 2)].count, 0);
  return weighted / (perEdge ** 2 * list.reduce((sum, p) => sum + p.count, 0));
}
