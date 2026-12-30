// @ts-expect-error the app itself has no Node types
import { existsSync, readFileSync } from 'node:fs';
// @ts-expect-error the app itself has no Node types
import { gunzipSync } from 'node:zlib';
import { VectorTile, type VectorTileFeature } from '@mapbox/vector-tile';
import {
  validateStyleMin,
  type LayerSpecification,
  type StyleSpecification,
} from '@maplibre/maplibre-gl-style-spec';
import { PbfReader } from 'pbf';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  style: null as unknown,
  handlers: {} as Record<string, () => void>,
  layout: {} as Record<string, string>,
}));

vi.mock('maplibre-gl/dist/maplibre-gl-worker.mjs?url', () => ({ default: '' }));
vi.mock('maplibre-gl', () => {
  class FakeMap {
    constructor(options: { style: unknown }) {
      fake.style = options.style;
    }
    on(event: string, handler: () => void) {
      fake.handlers[event] = handler;
    }
    getCanvas = () => ({ addEventListener: () => {} });
    addControl = () => {};
    hasImage = () => true;
    setMissingStyleImageResolver = () => {};
    getLayer = () => undefined;
    addLayer = () => {};
    setTerrain = () => {};
    triggerRepaint = () => {};
    setLayoutProperty = (id: string, _name: string, value: string) => {
      fake.layout[id] = value;
    };
  }
  return {
    Map: FakeMap,
    ScaleControl: class {},
    Marker: class {},
    addProtocol: () => {},
    setWorkerUrl: () => {},
  };
});

import { CloudOverlayManager } from '../data/cloud-overlay';
import { contourLevels } from '../data/contour-protocol';
import { DemTileCache } from '../data/dem';
import {
  BUNDLED_MAX_ZOOM,
  bundledTileUrl,
  hasBundledTile,
  type BundledTileset,
} from '../data/bundled-tiles';
import { SurfaceWeatherStore } from '../data/surface-weather';
import { TerrainProtocolManager } from '../data/terrain-protocol';
import { WeatherProtocolManager } from '../data/weather-protocol';
import { MapController } from '../map/map-controller';
import { HIKING_LAYER_IDS } from '../map/hiking-layers';
import { SKI_LAYER_IDS } from '../map/ski-layers';
import { TOPO_LAYER_IDS } from '../map/topo-layers';

function createController(basemap: 'topo' | 'satellite', season: 'summer' | 'winter'): MapController {
  const dem = new DemTileCache();
  const controller = new MapController(
    { querySelector: () => null } as unknown as HTMLElement,
    new TerrainProtocolManager(dem),
    new WeatherProtocolManager(new SurfaceWeatherStore(), new DemTileCache()),
    new CloudOverlayManager(dem),
    { lng: 11.4, lat: 47.27, zoom: 11, pitch: 44, bearing: 0, is3D: false, basemap, season, hillshade: true },
    { onMapClick: () => {}, onViewChange: () => {} }
  );
  fake.handlers.load();
  return controller;
}

const style = () => fake.style as StyleSpecification;
const layer = (id: string) => style().layers.find((l) => l.id === id) as LayerSpecification;

beforeEach(() => {
  fake.layout = {};
  const context = new Proxy({}, { get: () => () => ({ addColorStop: () => {} }), set: () => true });
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) });
});

describe('labels and lines are live, never printed into an image', () => {
  it('uses a valid style', () => {
    createController('topo', 'winter');
    expect(validateStyleMin(style()).map((e) => e.message)).toEqual([]);
    for (const font of ['Noto Sans Bold', 'Noto Sans Regular']) {
      expect(existsSync(`public/fonts/${font}/0-255.pbf`)).toBe(true);
    }
    expect(style().glyphs).toMatch(/\/fonts\/\{fontstack\}\/\{range\}\.pbf$/);
  });

  it.each(['summer', 'winter'] as const)('has no image tiles with text on them in %s', (season) => {
    createController('topo', season);
    const printed = style()
      .layers.filter((l) => l.type === 'raster' && l.layout?.visibility !== 'none')
      .map((l) => l.id);
    expect(printed).toEqual([]);
    expect(JSON.stringify(style().sources)).not.toMatch(/waymarkedtrails|opensnowmap|opentopomap|pixelkarte/);
  });

  it('shows pistes in winter and hiking routes in summer, on both base maps', () => {
    const controller = createController('satellite', 'winter');
    for (const id of SKI_LAYER_IDS) expect(layer(id).layout?.visibility).toBe('visible');
    for (const id of HIKING_LAYER_IDS) expect(layer(id).layout?.visibility).toBe('none');
    controller.setSeason('summer');
    for (const id of SKI_LAYER_IDS) expect(fake.layout[id]).toBe('none');
    for (const id of HIKING_LAYER_IDS) expect(fake.layout[id]).toBe('visible');
  });

  it('hides every topo layer on Satellite', () => {
    const controller = createController('satellite', 'winter');
    for (const id of TOPO_LAYER_IDS) expect(layer(id).layout?.visibility).toBe('none');
    controller.setBasemap('topo');
    for (const id of TOPO_LAYER_IDS) expect(fake.layout[id]).toBe('visible');
  });

  it('gives town names space before peak names', () => {
    createController('topo', 'winter');
    const ids = style().layers.map((l) => l.id);
    expect(ids.indexOf('alps-town-labels')).toBeGreaterThan(ids.indexOf('alps-peak-labels'));
  });

  it('draws a thick contour at a multiple of the thin ones', () => {
    for (const z of [11, 12, 13, 14]) {
      const [thin, thick] = contourLevels(z);
      expect(thick % thin).toBe(0);
    }
  });
});

describe('bundled pistes, lifts and peaks', () => {
  function featuresAt(lng: number, lat: number, layerName: string, set: BundledTileset = 'ski'): VectorTileFeature[] {
    const n = 2 ** BUNDLED_MAX_ZOOM;
    const rad = (lat * Math.PI) / 180;
    const x = Math.floor(((lng + 180) / 360) * n);
    const y = Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n);
    expect(hasBundledTile(set, BUNDLED_MAX_ZOOM, x, y)).toBe(true);
    const file = `public${bundledTileUrl(set, BUNDLED_MAX_ZOOM, x, y)}`;
    expect(existsSync(file)).toBe(true);
    const tile = new VectorTile(new PbfReader(gunzipSync(readFileSync(file))));
    const l = tile.layers[layerName];
    return l ? Array.from({ length: l.length }, (_, i) => l.feature(i)) : [];
  }
  const values = (fs: VectorTileFeature[], key: string) => fs.map((f) => f.properties[key]);

  it.each([
    ['Ischgl', 10.31, 46.98],
    ['St. Anton', 10.24, 47.14],
    ['Zermatt', 7.73, 45.98],
    ["Val d'Isère", 6.95, 45.44],
    ['Cortina', 12.08, 46.54],
    ['Kitzbühel', 12.37, 47.42],
  ])('has downhill pistes, gondolas and chairlifts around %s', (_name, lng, lat) => {
    const pistes = featuresAt(lng, lat, 'piste').filter((f) => f.properties.kind === 'downhill');
    expect(pistes.length).toBeGreaterThan(10);
    expect(pistes.some((f) => f.properties.diff)).toBe(true);
    const lifts = values(featuresAt(lng, lat, 'lift'), 'kind');
    expect(lifts).toContain('gondola');
    expect(lifts).toContain('chair');
  });

  it('keeps the summits around Innsbruck and leaves out knolls in the valley', () => {
    const peaks = featuresAt(11.383, 47.306, 'peak').concat(featuresAt(11.462, 47.212, 'peak'));
    const names = values(peaks, 'name');
    expect(names).toContain('Hafelekarspitze');
    expect(names).toContain('Patscherkofel');
    for (const p of peaks) expect(p.properties.rise).toBeGreaterThanOrEqual(300);
    const valley = values(featuresAt(11.4, 47.25, 'peak'), 'name');
    expect(valley).not.toContain('Bergisel');
    expect(valley).not.toContain('Lanser Kopf');
  });

  it.each([
    ['Karwendel', 11.42, 47.33],
    ['Zermatt', 7.75, 46.02],
    ['Chamonix', 6.87, 45.92],
    ['Drei Zinnen', 12.3, 46.62],
  ])('has hiking routes with names or numbers around %s', (_name, lng, lat) => {
    const routes = featuresAt(lng, lat, 'route', 'hiking').concat(featuresAt(lng, lat, 'route_local', 'hiking'));
    expect(routes.filter((f) => f.properties.label).length).toBeGreaterThan(5);
  });
});
