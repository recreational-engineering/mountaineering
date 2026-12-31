import { beforeEach, describe, expect, it, vi } from 'vitest';

interface StyleLayer {
  id: string;
  type: string;
  layout?: { visibility?: string };
}

const fake = vi.hoisted(() => ({
  style: null as null | { layers: StyleLayer[]; sources: Record<string, { tiles?: string[] }> },
  handlers: {} as Record<string, () => void>,
  once: {} as Record<string, () => void>,
  layers: [] as Array<[id: string, before: string]>,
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
    once(event: string, handler: () => void) {
      fake.once[event] = handler;
    }
    getCanvas = () => ({ addEventListener: () => {} });
    addControl = () => {};
    hasImage = () => true;
    setMissingStyleImageResolver = () => {};
    getLayer = () => undefined;
    addLayer = ({ id }: { id: string }, before: string) => {
      fake.layers.push([id, before]);
    };
    setTerrain = () => {};
    getTerrain = () => null;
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

import { DemTileCache } from '../data/dem';
import { TerrainProtocolManager } from '../data/terrain-protocol';
import { SurfaceWeatherStore } from '../data/surface-weather';
import { CloudGroundLayer } from '../map/cloud-ground-layer';
import { MapController } from '../map/map-controller';
import { cloudsOf } from './cloud-fixtures';

describe('MapController cloud layer', () => {
  let controller: MapController;
  let shown: ReturnType<typeof vi.spyOn>;
  const clouds = cloudsOf({ cloudLow: 50 });

  beforeEach(() => {
    fake.layers = [];
    fake.layout = {};
    fake.once = {};
    // Swallows every drawing call of the icon sprites
    const context = new Proxy({}, { get: () => () => ({ addColorStop: () => {} }), set: () => true });
    const canvas = { getContext: () => context };
    vi.stubGlobal('document', { createElement: () => canvas });
    shown = vi.spyOn(CloudGroundLayer.prototype, 'setField');
    const demCache = new DemTileCache();
    controller = new MapController(
      { querySelector: () => null } as unknown as HTMLElement,
      new TerrainProtocolManager(demCache),
      {
        store: new SurfaceWeatherStore(),
        loadDem: (z, x, y) => demCache.getTile(z, x, y),
        turn: () => Promise.resolve(),
      },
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
    shown.mockClear();
  });

  it('lays the ground overlay below the slope layer and the 3D clouds below the labels', () => {
    expect(fake.layers).toEqual([
      ['overlay-drape-split', 'layer-slope'],
      ['layer-snow-height', 'layer-slope'],
      ['layer-snow-quality', 'layer-slope'],
      ['layer-new-snow-72', 'layer-slope'],
      ['layer-new-snow-24', 'layer-slope'],
      ['layer-temp', 'layer-slope'],
      ['layer-precip', 'layer-slope'],
      ['layer-wind', 'layer-slope'],
      ['layer-sun', 'layer-slope'],
      ['layer-cloud', 'layer-slope'],
      ['layer-cloud-3d', 'alps-peak-labels'],
    ]);
    const ids = fake.style!.layers.map((l) => l.id);
    expect(ids).toContain('layer-slope');
    expect(fake.layout['layer-cloud']).toBe('none');
  });

  it('gives the ground its clouds only while the layer is visible', () => {
    controller.setCloudField(clouds);
    expect(shown).not.toHaveBeenCalled();

    controller.setLayerVisibility('cloud', true);
    expect(shown).toHaveBeenLastCalledWith(clouds);
    expect(fake.layout['layer-cloud']).toBe('visible');

    controller.setLayerVisibility('cloud', false);
    expect(shown).toHaveBeenLastCalledWith(null);
    expect(fake.layout['layer-cloud']).toBe('none');
  });

  it('adds both cloud layers again after a lost WebGL context', () => {
    controller.setLayerVisibility('cloud', true);
    controller.setCloudField(clouds);
    const added = fake.layers;
    fake.layers = [];
    fake.layout = {};
    fake.handlers.webglcontextrestored();
    expect(fake.layers).toEqual([]);
    fake.once['style.load']();
    expect(fake.layers).toEqual(added);
    expect(fake.layout['layer-cloud']).toBe('visible');
    expect(shown).toHaveBeenLastCalledWith(clouds);
  });
});
