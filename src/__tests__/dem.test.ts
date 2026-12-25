import { describe, expect, it } from 'vitest';
import {
  aspectDegToCardinal,
  computeSlopeAndAspect,
  decodeTerrarium,
  lngLatToTilePixel,
  metersPerPixelAtLat,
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
});
