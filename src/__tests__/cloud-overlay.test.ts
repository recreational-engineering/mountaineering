import { describe, expect, it } from 'vitest';
import { CLOUD_ABOVE_RED_RGBA, CLOUD_CLEAR_GREEN_RGBA } from '../config/scales';
import { OVERCAST_MIN, SCATTERED_MAX } from '../data/cloud-field';
import {
  CloudOverlayManager,
  reliefLight,
  renderCloudTileRgba,
  resampleDem,
} from '../data/cloud-overlay';
import { DemTileCache } from '../data/dem';
import { cloudsOf, coveredShare, isRed, tileAt } from './cloud-fixtures';

const STRATUS = { elevation: 900, cloudTotal: 45, cloudLow: 45, cloud850: 45, gh850: 1500 };
const SIZE = 64;
const TILE = { ...tileAt(11.4, 47.27, 10), tileSize: SIZE };

describe('ground overlay', () => {
  const field = cloudsOf(STRATUS);

  it('is either red or green everywhere, with no soft transition', () => {
    const { rgba } = renderCloudTileRgba({ field, ...tileAt(11.4, 47.27, 9), tileSize: SIZE });
    const colors = new Set<string>();
    for (let i = 0; i < rgba.length; i += 4) colors.add(rgba.slice(i, i + 4).join());
    expect([...colors].sort()).toEqual(
      [CLOUD_CLEAR_GREEN_RGBA.join(), CLOUD_ABOVE_RED_RGBA.join()].sort()
    );
  });

  it('is green all over when there is no cloud', () => {
    expect(coveredShare(cloudsOf({}), TILE)).toBe(0);
  });

  it('is red below a low cloud as well as below a cloud above 4000 m', () => {
    const overcast = [
      { cloudLow: 95, cloud850: 95 },
      { cloudMid: 95, cloud700: 95 },
      { cloudMid: 95, cloud500: 95 },
      { cloudHigh: 95 },
    ];
    for (const opts of overcast) expect(coveredShare(cloudsOf(opts), TILE)).toBe(1);
  });

  it('is green on summits that stand above the clouds', () => {
    const closed = cloudsOf({ ...STRATUS, cloudLow: 100, cloud850: 100 });
    const share = (elevation: number) =>
      coveredShare(closed, { ...TILE, groundM: new Float32Array(SIZE * SIZE).fill(elevation) });
    expect(share(1200)).toBe(1);
    expect(share(2600)).toBe(0);
  });

  it('covers as much ground as the forecast says and closes the layer when it is overcast', () => {
    const share = (cover: number) => {
      const f = cloudsOf({ ...STRATUS, cloudLow: cover * 100, cloud850: cover * 100 });
      const tiles = [[8, 9.5], [8, 13], [8, 7], [8, 15]].map(([z, lng]) => tileAt(lng, 46.8, z));
      const shares = tiles.map((t) => coveredShare(f, { ...t, tileSize: 128 }));
      return shares.reduce((a, b) => a + b, 0) / shares.length;
    };
    for (const cover of [0.15, 0.3, SCATTERED_MAX]) {
      expect(Math.abs(share(cover) - cover)).toBeLessThan(0.06);
    }
    expect(share(0.65)).toBeGreaterThan(share(SCATTERED_MAX));
    expect(share(OVERCAST_MIN)).toBe(1);
    expect(share(1)).toBe(1);
  });

  it('stands out from green forest and meadow on satellite images at the default opacity', () => {
    const opacity = 0.65;
    for (const ground of [
      [38, 56, 32], // conifer forest
      [84, 108, 58], // meadow
      [120, 134, 84], // alpine pasture
    ]) {
      const [r, g, b] = ground.map((c, i) => c * (1 - opacity) + CLOUD_CLEAR_GREEN_RGBA[i] * opacity);
      const greenness = g - Math.max(r, b);
      const satelliteGreenness = ground[1] - Math.max(ground[0], ground[2]);
      expect(greenness).toBeGreaterThan(90);
      expect(greenness).toBeGreaterThan(satelliteGreenness * 4);
    }
  });

  it('reads ground altitude from a parent tile when zoomed in further than the terrain data', () => {
    const elevations = Float32Array.from({ length: 16 }, (_, i) => (i % 4) * 100);
    const dem = { z: 14, x: 5, y: 7, size: 4, elevations };
    // Right half of the parent tile, whose altitude rises from west to east
    const ground = resampleDem(dem, elevations, 15, 11, 14, 4);
    expect(Array.from(ground.subarray(0, 4))).toEqual([175, 225, 275, 300]);
  });
});

describe('relief under the green', () => {
  const field = cloudsOf({});
  const size = 32;
  const tile = tileAt(11.4, 47.27, 12);

  /** Tile whose west half faces the sun in the west and whose east half faces away from it. */
  const ridge = (steepness: number) => {
    const elevations = Float32Array.from(
      { length: size * size },
      (_, i) => 2000 - Math.abs((i % size) - size / 2) * steepness
    );
    const light = reliefLight({ ...tile, size, elevations });
    const { rgba } = renderCloudTileRgba({ field, ...tile, tileSize: size, light });
    const at = (px: number) => Array.from(rgba.subarray((16 * size + px) * 4, (16 * size + px) * 4 + 4));
    return { sunny: at(8), shaded: at(24) };
  };

  it('shows the shape of the ground: slopes away from the sun are clearly darker', () => {
    const { sunny, shaded } = ridge(150); // about 27 degrees at this tile size
    expect(sunny[1]).toBeGreaterThan(shaded[1] * 1.5);
  });

  it('stays green and opaque on every slope, however steep', () => {
    for (const steepness of [0, 60, 150, 400, 2000]) {
      for (const [r, g, b, a] of Object.values(ridge(steepness))) {
        expect(g).toBeGreaterThan(Math.max(r, b) + 60);
        expect(a).toBe(255);
      }
    }
  });
});

describe('overlay stays the same while the time is frozen', () => {
  const field = cloudsOf((lng, lat) => {
    const cover = 40 + 40 * Math.sin(lng * 3 + lat);
    return { ...STRATUS, cloudLow: cover, cloud850: cover };
  });

  it('keeps its version for the same clouds, and gets a new one for others', () => {
    const manager = new CloudOverlayManager(new DemTileCache());
    const { version } = manager.show(field);
    for (let i = 0; i < 5; i++) expect(manager.show(field).version).toBe(version);
    expect(manager.show(cloudsOf(STRATUS)).version).toBe(version + 1);
  });

  it('shows the same ground state at every zoom level', () => {
    const size = 256;
    const parent = tileAt(11.4, 47.27, 9);
    const coarse = renderCloudTileRgba({ field, ...parent, tileSize: size }).rgba;
    // Differences are allowed only on the pixels that a cloud edge runs through
    const isOnEdge = (r: number, c: number) => {
      const here = isRed(coarse, r * size + c);
      for (let y = Math.max(0, r - 1); y <= Math.min(size - 1, r + 1); y++) {
        for (let x = Math.max(0, c - 1); x <= Math.min(size - 1, c + 1); x++) {
          if (isRed(coarse, y * size + x) !== here) return true;
        }
      }
      return false;
    };
    let compared = 0;
    let wrong = 0;
    for (const deeper of [2, 4]) {
      const span = Math.pow(2, deeper);
      const cells = size / span;
      for (let k = 0; k < span; k++) {
        const fine = renderCloudTileRgba({
          field,
          z: parent.z + deeper,
          x: parent.x * span + k,
          y: parent.y * span + k,
          tileSize: size,
        }).rgba;
        for (let r = 0; r < cells; r++) {
          for (let c = 0; c < cells; c++) {
            const row = k * cells + r;
            const col = k * cells + c;
            compared++;
            const same =
              isRed(coarse, row * size + col) ===
              isRed(fine, (r + 0.5) * span * size + (c + 0.5) * span);
            if (!same && !isOnEdge(row, col)) wrong++;
          }
        }
      }
    }
    expect(compared).toBeGreaterThan(5000);
    // A wisp can be narrower than one coarse pixel
    expect(wrong / compared).toBeLessThan(0.001);
  });

  it('covers the Alps up to their edge at the deepest zoom', () => {
    const tile = tileAt(7.66, 45.98, 16);
    expect(renderCloudTileRgba({ field: cloudsOf({}), ...tile, tileSize: 8 }).hasVisible).toBe(true);
  });
});
