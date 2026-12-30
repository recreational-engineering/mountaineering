import { describe, expect, it, vi } from 'vitest';
import {
  elevationsFromParent,
  aspectDegToCardinal,
  computeSlopeAndAspect,
  decodeTerrarium,
  DemTileCache,
  lngLatToTilePixel,
  metersPerPixelAtLat,
  type DemTile,
} from '../data/dem';

describe('DEM math', () => {
  it('decodes Terrarium RGB elevations accurately', () => {
    // Sea level: 32768 -> R=128, G=0, B=0
    expect(decodeTerrarium(128, 0, 0)).toBeCloseTo(0, 4);
    // Matterhorn ~4478 m -> 37246 -> R=145, G=126, B=0
    expect(decodeTerrarium(145, 126, 0)).toBeCloseTo(4478, 4);
    // Negative elevation (-100 m) -> 32668 -> R=127, G=156, B=0
    expect(decodeTerrarium(127, 156, 0)).toBeCloseTo(-100, 4);
  });

  it('computes tile coordinates and pixel indices inside bounds', () => {
    const pos = lngLatToTilePixel(7.6586, 45.9766, 13, 512);
    expect(pos.x).toBe(4270);
    expect(pos.y).toBe(2915);
    expect(pos.px).toBeGreaterThanOrEqual(0);
    expect(pos.px).toBeLessThan(512);
    expect(pos.py).toBeGreaterThanOrEqual(0);
    expect(pos.py).toBeLessThan(512);
  });

  it('computes realistic ground spacing in the Alps at z13 (512px)', () => {
    const mpp = metersPerPixelAtLat(46, 13, 512);
    expect(mpp).toBeGreaterThan(5.5);
    expect(mpp).toBeLessThan(7.5);
  });

  it('computes 0° slope on a flat plane', () => {
    const grid = new Float32Array(9).fill(2000);
    const res = computeSlopeAndAspect(grid, 3, 3, 1, 1, 10);
    expect(res.elevation).toBe(2000);
    expect(res.slopeDeg).toBeCloseTo(0, 4);
    expect(res.aspectCardinal).toBe('Flat');
  });

  it('computes 45° South-facing slope accurately', () => {
    // Elevation decreases going South (increasing y) by 10m per 10m pixel
    const mpp = 10;
    const grid = new Float32Array([
      100, 100, 100,
      90, 90, 90,
      80, 80, 80,
    ]);
    const res = computeSlopeAndAspect(grid, 3, 3, 1, 1, mpp);
    expect(res.slopeDeg).toBeCloseTo(45, 2);
    expect(res.aspectDeg).toBeCloseTo(180, 2);
    expect(res.aspectCardinal).toBe('S');
  });

  it('computes 30° North-facing slope accurately', () => {
    const mpp = 10;
    const rise = mpp * Math.tan((30 * Math.PI) / 180);
    const grid = new Float32Array([
      100, 100, 100,
      100 + rise, 100 + rise, 100 + rise,
      100 + 2 * rise, 100 + 2 * rise, 100 + 2 * rise,
    ]);
    const res = computeSlopeAndAspect(grid, 3, 3, 1, 1, mpp);
    expect(res.slopeDeg).toBeCloseTo(30, 2);
    expect(res.aspectCardinal).toBe('N');
  });

  it('computes East and West aspects accurately', () => {
    // Higher in West, lower in East -> downhill East
    const eastGrid = new Float32Array([
      110, 100, 90,
      110, 100, 90,
      110, 100, 90,
    ]);
    expect(computeSlopeAndAspect(eastGrid, 3, 3, 1, 1, 10).aspectCardinal).toBe('E');

    // Higher in East, lower in West -> downhill West
    const westGrid = new Float32Array([
      90, 100, 110,
      90, 100, 110,
      90, 100, 110,
    ]);
    expect(computeSlopeAndAspect(westGrid, 3, 3, 1, 1, 10).aspectCardinal).toBe('W');
  });

  it('maps degrees to cardinal directions', () => {
    expect(aspectDegToCardinal(0)).toBe('N');
    expect(aspectDegToCardinal(359)).toBe('N');
    expect(aspectDegToCardinal(90)).toBe('E');
    expect(aspectDegToCardinal(225)).toBe('SW');
  });

  it('ref-counts shared inflight DEM fetches so aborting one caller does not poison another', async () => {
    const cache = new DemTileCache(8);
    let resolveFetch!: (tile: DemTile) => void;
    let internalSignalAborted = false;

    const fakeTile: DemTile = {
      z: 12,
      x: 2177,
      y: 1436,
      size: 2,
      elevations: new Float32Array([2000, 2000, 2000, 2000]),
    };

    vi.spyOn(
      cache as unknown as { fetchAndDecode: (z: number, x: number, y: number, signal?: AbortSignal) => Promise<DemTile> },
      'fetchAndDecode'
    ).mockImplementation((_z, _x, _y, signal) => {
      signal?.addEventListener('abort', () => {
        internalSignalAborted = true;
      });
      return new Promise<DemTile>((resolve) => {
        resolveFetch = resolve;
      });
    });

    const ctrl1 = new AbortController();
    const ctrl2 = new AbortController();

    const p1 = cache.getTile(12, 2177, 1436, ctrl1.signal);
    const p2 = cache.getTile(12, 2177, 1436, ctrl2.signal);

    // Abort caller 1 while caller 2 is still waiting
    ctrl1.abort();
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
    expect(internalSignalAborted).toBe(false);

    // Resolve shared fetch -> caller 2 still receives the tile cleanly
    resolveFetch(fakeTile);
    await expect(p2).resolves.toEqual(fakeTile);
  });
});

describe('elevationsFromParent', () => {
  // A plane that rises to the east and falls to the south, in units of the finer tile's pixels
  const size = 64;
  const parent = Float32Array.from({ length: size * size }, (_, i) => ((i % size) + 0.5) * 10 - (Math.floor(i / size) + 0.5) * 4);

  it.each([[1, 3, 2], [2, 6, 5]])('cuts out the right part, smoothly, %i levels up', (up, x, y) => {
    const span = 2 ** up;
    const out = elevationsFromParent(parent, size, up, x, y, size);
    for (const [px, py] of [[10, 20], [33, 40], [50, 12]]) {
      const east = ((x % span) + (px + 0.5) / size) * (size / span);
      const south = ((y % span) + (py + 0.5) / size) * (size / span);
      expect(out[py * size + px]).toBeCloseTo(east * 10 - south * 4, 2);
    }
  });
});
