import { beforeEach, describe, expect, it, vi } from 'vitest';

interface StyleLayer {
  id: string;
  type: string;
  layout?: { visibility?: string };
}

const fake = vi.hoisted(() => ({
  style: null as null | { layers: StyleLayer[]; sources: Record<string, { tiles?: string[] }> },
  handlers: {} as Record<string, () => void>,
  setTiles: null as null | ((id: string, tiles: string[]) => void),
  layout: {} as Record<string, string>,
}));

vi.mock('maplibre-gl/dist/maplibre-gl-worker.mjs?url', () => ({ default: '' }));
vi.mock('maplibre-gl', () => {
  class FakeMap {
    constructor(options: { style: typeof fake.style }) {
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
    getSource = (id: string) => ({ setTiles: (tiles: string[]) => fake.setTiles?.(id, tiles) });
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

import { ALPS_WEATHER_BBOX } from '../config/alps';
import { CloudForecastStore } from '../data/cloud-forecast';
import { CloudOverlayManager } from '../data/cloud-overlay';
import { DemTileCache } from '../data/dem';
import { TerrainProtocolManager } from '../data/terrain-protocol';
import { SurfaceWeatherStore } from '../data/surface-weather';
import { WeatherProtocolManager } from '../data/weather-protocol';
import { MapController } from '../map/map-controller';
import { makeGrid } from './cloud-fixtures';

describe('MapController cloud layer', () => {
  const cloudTiles: string[][] = [];
  let controller: MapController;
  let overlay: CloudOverlayManager;

  beforeEach(() => {
    cloudTiles.length = 0;
    fake.layout = {};
    fake.setTiles = (id, tiles) => {
      if (id === 'weather-cloud') cloudTiles.push(tiles);
    };
    // Swallows every drawing call of the icon sprites
    const context = new Proxy({}, { get: () => () => ({ addColorStop: () => {} }), set: () => true });
    const canvas = { getContext: () => context };
    vi.stubGlobal('document', { createElement: () => canvas });
    const demCache = new DemTileCache();
    overlay = new CloudOverlayManager(demCache);
    controller = new MapController(
      { querySelector: () => null } as unknown as HTMLElement,
      new TerrainProtocolManager(demCache),
      new WeatherProtocolManager(new SurfaceWeatherStore(), new DemTileCache()),
      overlay,
      {
        lng: 11.4,
        lat: 47.27,
        zoom: 11,
        pitch: 44,
        bearing: 0,
        is3D: false,
        basemap: 'satellite',
        season: 'summer',
        hillshade: true,
      },
      { onMapClick: () => {}, onViewChange: () => {} }
    );
    fake.handlers.load();
  });

  it('reloads the ground overlay when the hour changes, never when only the map moved', () => {
    const grid = makeGrid('g', ALPS_WEATHER_BBOX, { cloudTotal: 50, cloudLow: 50, cloud850: 50 });
    const store = new CloudForecastStore();
    const show = (hour: number, weatherVersion: number) => {
      // What a settled pan does: other weather layers get a new version, clouds are shown again
      controller.refreshWeatherSources(weatherVersion, ['cloud']);
      const { field, version } = overlay.show(store.getField(grid, `2026-12-30T${hour}:00`));
      controller.setCloudField(field, version);
    };
    show(12, 2);
    expect(cloudTiles).toEqual([['clouds://v1/{z}/{x}/{y}']]);
    show(12, 3);
    show(12, 4);
    expect(cloudTiles).toHaveLength(1);
    show(13, 5);
    expect(cloudTiles).toHaveLength(2);
  });
});
