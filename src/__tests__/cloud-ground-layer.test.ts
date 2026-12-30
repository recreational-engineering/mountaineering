import type { Map as MapLibreMap } from 'maplibre-gl';
import { describe, expect, it, vi } from 'vitest';
import type { DemTile } from '../data/dem';
import {
  CloudGroundLayer,
  findStandIns,
  groundTileOf,
  hasForecast,
  partOfTile,
  rectInTile,
} from '../map/cloud-ground-layer';
import { cloudsOf, tileAt } from './cloud-fixtures';

/** A WebGL context that accepts every call and counts them by name. */
function fakeGl() {
  const calls: Record<string, number> = {};
  const gl = new Proxy({} as Record<string, unknown>, {
    get: (_, name: string) => {
      if (/^[A-Z0-9_]+$/.test(name)) return name.length;
      return () => {
        calls[name] = (calls[name] ?? 0) + 1;
        return /^(create|get)/.test(name) ? {} : undefined;
      };
    },
  });
  return { gl: gl as unknown as WebGL2RenderingContext, calls };
}

function setup(getDem: (z: number, x: number, y: number) => Promise<DemTile>) {
  const { gl, calls } = fakeGl();
  const tiles = [tileAt(11.4, 47.27, 15), tileAt(11.4, 47.27, 14), tileAt(-60, 10, 9)];
  const map = {
    getCanvas: () => ({ addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    getTerrain: () => ({}),
    triggerRepaint: vi.fn(),
    coveringTiles: () => tiles.map((canonical) => ({ canonical, wrap: 0 })),
  } as unknown as MapLibreMap;
  const layer = new CloudGroundLayer(getDem);
  layer.onAdd(map, gl);
  return { layer, map, gl, calls };
}

const flatDem = async (z: number, x: number, y: number): Promise<DemTile> => ({
  z,
  x,
  y,
  size: 4,
  elevations: new Float32Array(16),
});

describe('cloud ground on the GPU', () => {
  it('reads terrain from the tile itself up to zoom 14 and from a part of its parent beyond', () => {
    const same = groundTileOf({ z: 12, x: 2177, y: 1435 });
    expect([same.z, same.x, same.y]).toEqual([12, 2177, 1435]);
    expect(same.rect(256)).toEqual([0, 0, 0.5]);

    const deep = groundTileOf({ z: 16, x: 34839, y: 22962 });
    expect([deep.z, deep.x, deep.y]).toEqual([14, 8709, 5740]);
    expect(deep.rect(512)).toEqual([384, 256, 0.25]);
  });

  it('places tiles of other zooms with north at the top of clip space', () => {
    const target = { z: 10, x: 544, y: 358 };
    expect(rectInTile(target, target)).toEqual([-1, 1, 2, -2]);
    // South-east quarter
    expect(rectInTile({ z: 11, x: 1089, y: 717 }, target)).toEqual([0, 0, 1, -1]);
    // The parent reaches beyond the target
    expect(rectInTile({ z: 9, x: 272, y: 179 }, target)).toEqual([-1, 1, 4, -4]);
    expect(rectInTile({ z: 11, x: 1090, y: 717 }, target)).toBeNull();
  });

  it('leaves out tiles without a forecast', () => {
    expect(hasForecast(tileAt(11.4, 47.27, 14))).toBe(true);
    expect(hasForecast({ z: 0, x: 0, y: 0 })).toBe(true);
    expect(hasForecast(tileAt(2, 47.27, 9))).toBe(false);
  });

  it('fills the place of a loading tile with drawn tiles, never two on top of each other', () => {
    const id = { z: 11, x: 1089, y: 717 };
    const parent = { id: { z: 10, x: 544, y: 358 } };
    const children = [{ id: { z: 12, x: 2178, y: 1434 } }, { id: { z: 12, x: 2179, y: 1435 } }];
    const grandchild = { id: { z: 13, x: 4356, y: 2868 } }; // Inside the first child
    const other = { id: { z: 11, x: 1088, y: 717 } };

    expect(partOfTile(id, parent.id)).toEqual([0.5, 0.5, 0.5]);
    expect(partOfTile(parent.id, id)).toBeNull();
    // Zoomed in: the matching quarter of the tile around it
    expect(findStandIns(id, [other, parent, ...children])).toEqual([
      { tile: parent, area: id, part: [0.5, 0.5, 0.5] },
    ]);
    // Zoomed out: the tiles inside it
    const inside = findStandIns(id, [other, grandchild, ...children]);
    expect(inside.map((s) => s.tile).sort((a, b) => a.id.x - b.id.x)).toEqual(children);
    expect(findStandIns(id, [other])).toEqual([]);
  });

  it('draws each tile once its terrain is there and again for every new field', async () => {
    const getDem = vi.fn(flatDem);
    const { layer, gl, calls } = setup(getDem);
    layer.setField(cloudsOf({ cloudLow: 50 }));
    const before = layer.terrainTileRevision;
    layer.prerender(gl);
    expect(calls.drawArrays).toBeUndefined();
    // The zoom 15 tile and its parent share one DEM tile
    expect(getDem).toHaveBeenCalledTimes(1);

    const loading = layer.whenGroundLoaded();
    expect(loading).not.toBeNull();
    await loading;
    expect(layer.terrainTileRevision).toBeGreaterThan(before);
    layer.prerender(gl);
    expect(layer.whenGroundLoaded()).toBeNull();
    expect(calls.drawArrays).toBe(2);

    const uploads = calls.texImage2D;
    const revision = layer.terrainTileRevision;
    layer.prerender(gl);
    expect(calls.drawArrays).toBe(2);
    expect(calls.texImage2D).toBe(uploads);
    expect(layer.terrainTileRevision).toBe(revision);

    layer.setField(cloudsOf({ cloudLow: 60 }));
    layer.prerender(gl);
    expect(calls.drawArrays).toBe(4);
    expect(calls.texImage2D).toBe(uploads + 2);
    expect(getDem).toHaveBeenCalledTimes(1);
  });

  it('draws without terrain that cannot be loaded, and asks for it again later', async () => {
    vi.useFakeTimers();
    const getDem = vi.fn((): Promise<DemTile> => Promise.reject(new Error('offline')));
    const { layer, gl, calls } = setup(getDem);
    layer.setField(cloudsOf({ cloudLow: 50 }));
    layer.prerender(gl);
    await layer.whenGroundLoaded();
    layer.prerender(gl);
    expect(layer.whenGroundLoaded()).toBeNull();
    expect(calls.drawArrays).toBe(2);
    expect(getDem).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(11_000);
    getDem.mockImplementation(() => flatDem(14, 0, 0));
    layer.prerender(gl);
    expect(calls.drawArrays).toBe(2);
    await layer.whenGroundLoaded();
    layer.prerender(gl);
    expect(getDem).toHaveBeenCalledTimes(2);
    expect(calls.drawArrays).toBe(4);
    vi.useRealTimers();
  });

  it('frees every texture, buffer and program it created', async () => {
    const { layer, map, gl, calls } = setup(flatDem);
    layer.setField(cloudsOf({ cloudLow: 50 }));
    layer.prerender(gl);
    await layer.whenGroundLoaded();
    layer.prerender(gl);
    layer.onRemove(map, gl);
    expect(calls.deleteTexture).toBe(calls.createTexture);
    expect(calls.deleteProgram).toBe(calls.createProgram);
    expect(calls.deleteFramebuffer).toBe(calls.createFramebuffer);
  });
});
