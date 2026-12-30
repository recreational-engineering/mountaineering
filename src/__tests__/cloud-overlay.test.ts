import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALPS_WEATHER_BBOX } from '../config/alps';
import { CLOUD_CLEAR_GREEN_RGBA } from '../config/scales';
import { CloudGridService } from '../data/cloud-grid';
import {
  CloudOverlayManager,
  rasterizeCloudTops,
  renderCloudTileRgba,
  reliefLight,
  resampleDem,
} from '../data/cloud-overlay';
import { DemTileCache, tileYToLat } from '../data/dem';
import {
  buildCloudField,
  mercatorXfromLng,
  mercatorYfromLat,
  OVERCAST_MIN_PCT,
  PUFF_INSTANCE_STRIDE_FLOATS,
  PUFF_TEMPLATE,
  PUFF_VERTEX_STRIDE_FLOATS,
  SCATTERED_MAX_PCT,
  type CloudField,
} from '../map/cloud-3d-geometry';
import { makeGrid } from './cloud-fixtures';

const STRATUS = { elevation: 900, cloudTotal: 45, cloud850: 45, gh850: 1500 };
const SIZE = 64;

function tileAt(lng: number, lat: number, z: number) {
  const n = Math.pow(2, z);
  return { z, x: Math.floor(mercatorXfromLng(lng) * n), y: Math.floor(mercatorYfromLat(lat) * n) };
}

const PUFF_ROWS: number[][][] = [];
for (let o = 0; o < PUFF_TEMPLATE.vertices.length; o += PUFF_VERTEX_STRIDE_FLOATS) {
  const row = Math.floor(o / PUFF_VERTEX_STRIDE_FLOATS / 12);
  (PUFF_ROWS[row] ??= []).push([PUFF_TEMPLATE.vertices[o], PUFF_TEMPLATE.vertices[o + 1]]);
}

/** Reference check that shares no code with the rasterizer: is a cloud vertically above? */
function isBelowCloud(field: CloudField, mercX: number, mercY: number): boolean {
  const inst = field.instances;
  for (let o = 0; o < inst.length; o += PUFF_INSTANCE_STRIDE_FLOATS) {
    const dx = (mercX - field.originX - inst[o]) / inst[o + 2];
    const dy = (mercY - field.originY - inst[o + 1]) / inst[o + 3];
    if (Math.abs(dx) > 1.3 || Math.abs(dy) > 1.3) continue;
    const x = dx * inst[o + 6] + dy * inst[o + 7];
    const y = -dx * inst[o + 7] + dy * inst[o + 6];
    for (const ring of PUFF_ROWS) {
      let inside = false;
      for (let a = 0, b = ring.length - 1; a < ring.length; b = a++) {
        const [xa, ya] = ring[a];
        const [xb, yb] = ring[b];
        if (ya > y !== yb > y && x < ((xb - xa) * (y - ya)) / (yb - ya) + xa) inside = !inside;
      }
      if (inside) return true;
    }
  }
  return false;
}

describe('green ground overlay', () => {
  const field = buildCloudField(makeGrid('stratus', ALPS_WEATHER_BBOX, STRATUS), 0);

  it('is green exactly where no 3D cloud is vertically above, with no soft transition', () => {
    const local = buildCloudField(makeGrid('local', [10.8, 47.0, 12.0, 47.6], STRATUS), 0);
    const tile = tileAt(11.4, 47.27, 10);
    const { rgba } = renderCloudTileRgba({ field: local, ...tile, tileSize: SIZE });
    const n = Math.pow(2, tile.z);
    let green = 0;
    let clear = 0;
    for (let py = 0; py < SIZE; py++) {
      for (let px = 0; px < SIZE; px++) {
        const color = Array.from(rgba.subarray((py * SIZE + px) * 4, (py * SIZE + px) * 4 + 4));
        const below = isBelowCloud(
          local,
          (tile.x + (px + 0.5) / SIZE) / n,
          (tile.y + (py + 0.5) / SIZE) / n
        );
        expect(color).toEqual(below ? [0, 0, 0, 0] : CLOUD_CLEAR_GREEN_RGBA);
        if (below) clear++;
        else green++;
      }
    }
    expect(green).toBeGreaterThan(300);
    expect(clear).toBeGreaterThan(300);
  });

  it('covers everything in green when there is no cloud', () => {
    const open = buildCloudField(makeGrid('open', ALPS_WEATHER_BBOX, { cloudTotal: 0 }), 0);
    const { rgba } = renderCloudTileRgba({ field: open, ...tileAt(11.4, 47.27, 10), tileSize: 16 });
    for (let i = 0; i < rgba.length; i += 4) {
      expect(Array.from(rgba.subarray(i, i + 4))).toEqual(CLOUD_CLEAR_GREEN_RGBA);
    }
  });

  it('is green on summits that stand above the clouds', () => {
    const tile = tileAt(11.4, 47.27, 10);
    const tops = rasterizeCloudTops({ field, ...tile, tileSize: SIZE });
    const covered = tops.findIndex((t) => t > 1400);
    expect(covered).toBeGreaterThanOrEqual(0);
    const alphaWithGround = (elevation: number) =>
      renderCloudTileRgba({
        field,
        ...tile,
        tileSize: SIZE,
        groundM: new Float32Array(SIZE * SIZE).fill(elevation),
      }).rgba[covered * 4 + 3];
    expect(alphaWithGround(tops[covered] - 20)).toBe(0);
    expect(alphaWithGround(tops[covered] + 20)).toBe(255);
  });

  it('closes the cloud layer where the forecast is overcast and opens it as cover drops', () => {
    const greenShare = (cover: number, extra = {}) => {
      const opts = { ...STRATUS, cloudTotal: cover, cloud850: cover, ...extra };
      const f = buildCloudField(makeGrid('cover', ALPS_WEATHER_BBOX, opts), 0);
      const valleyFloor = new Float32Array(256 * 256).fill(600);
      const { rgba } = renderCloudTileRgba({
        field: f,
        ...tileAt(11.4, 47.27, 8),
        tileSize: 256,
        groundM: valleyFloor,
      });
      let green = 0;
      for (let i = 3; i < rgba.length; i += 4) if (rgba[i] > 0) green++;
      return green / (256 * 256);
    };
    const deep = { cloud750: 90, cloud700: 90 };
    expect(greenShare(OVERCAST_MIN_PCT)).toBe(0);
    expect(greenShare(100)).toBe(0);
    expect(greenShare(90, { cloud750: 90 })).toBe(0);
    expect(greenShare(90, deep)).toBe(0);

    // Scattered clouds cover about as much ground as the forecast says
    for (const cover of [15, 30, SCATTERED_MAX_PCT]) {
      expect(Math.abs(1 - greenShare(cover) - cover / 100)).toBeLessThan(0.05);
    }
    expect(greenShare(65)).toBeLessThan(greenShare(SCATTERED_MAX_PCT));
    expect(greenShare(75)).toBeLessThan(greenShare(65));
  });

  it('is red below high cloud, also between the 3D clouds', () => {
    const high = buildCloudField(
      makeGrid('high', ALPS_WEATHER_BBOX, { cloudTotal: 90, cloud600: 90, gh600: 4250 }),
      0
    );
    const { rgba } = renderCloudTileRgba({ field: high, ...tileAt(11.4, 47.27, 10), tileSize: 16 });
    for (let i = 0; i < rgba.length; i += 4) {
      expect(rgba[i]).toBeGreaterThan(rgba[i + 1] + 100);
      expect(rgba[i + 3]).toBeGreaterThan(90);
    }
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
  const field = buildCloudField(makeGrid('open', ALPS_WEATHER_BBOX, { cloudTotal: 0 }), 0);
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
  const patchy = makeGrid(
    'patchy',
    ALPS_WEATHER_BBOX,
    (lng, lat) => ({
      ...STRATUS,
      cloudTotal: 40 + 40 * Math.sin(lng * 3 + lat),
      cloud850: 40 + 40 * Math.sin(lng * 3 + lat),
    }),
    22,
    12
  );

  it('does not rebuild for the same forecast and hour, and does for another hour', () => {
    const manager = new CloudOverlayManager(new DemTileCache());
    const first = manager.update(patchy, 0);
    for (let i = 0; i < 5; i++) {
      const again = manager.update(patchy, 0);
      expect(again.field).toBe(first.field);
      expect(again.version).toBe(first.version);
    }
    expect(manager.update(patchy, 1).version).toBe(first.version + 1);
  });

  it('shows the same ground state at every zoom level', () => {
    const field = buildCloudField(patchy, 0);
    const parent = tileAt(11.4, 47.27, 8);
    const size = 256;
    const coarse = renderCloudTileRgba({ field, ...parent, tileSize: size }).rgba;
    let compared = 0;
    // Differences are allowed only on the pixels that a cloud edge runs through
    const isOnEdge = (r: number, c: number) => {
      const alphas = new Set<number>();
      for (let y = Math.max(0, r - 1); y <= Math.min(size - 1, r + 1); y++) {
        for (let x = Math.max(0, c - 1); x <= Math.min(size - 1, c + 1); x++) {
          alphas.add(coarse[(y * size + x) * 4 + 3]);
        }
      }
      return alphas.size > 1;
    };
    let wrong = 0;
    for (const deeper of [2, 4]) {
      const span = Math.pow(2, deeper);
      for (let k = 0; k < span; k++) {
        // A diagonal of child tiles: many places without rendering all of them
        const fine = renderCloudTileRgba({
          field,
          z: parent.z + deeper,
          x: parent.x * span + k,
          y: parent.y * span + k,
          tileSize: size,
        }).rgba;
        const cells = size / span;
        for (let r = 0; r < cells; r++) {
          for (let c = 0; c < cells; c++) {
            const row = k * cells + r;
            const col = k * cells + c;
            const fineIdx = (r + 0.5) * span * size + (c + 0.5) * span;
            compared++;
            const same = coarse[(row * size + col) * 4 + 3] === fine[fineIdx * 4 + 3];
            if (!same && !isOnEdge(row, col)) wrong++;
          }
        }
      }
    }
    expect(compared).toBeGreaterThan(5000);
    // A gap between two clouds can be narrower than one coarse pixel
    expect(wrong / compared).toBeLessThan(0.0005);
  });

  it('covers the whole tile range of the Alps without gaps outside the clouds', () => {
    const open = buildCloudField(makeGrid('open', ALPS_WEATHER_BBOX, { cloudTotal: 0 }), 0);
    const tile = tileAt(7.66, 45.98, 16);
    expect(tileYToLat(tile.y, 16)).toBeLessThan(48.5);
    expect(renderCloudTileRgba({ field: open, ...tile, tileSize: 8 }).hasVisible).toBe(true);
  });
});

describe('CloudGridService (one fixed forecast grid for all camera positions)', () => {
  const times = ['2026-12-30T12:00', '2026-12-30T13:00'];
  const base = { ...makeGrid('alps-base', ALPS_WEATHER_BBOX, STRATUS), times };

  const respond = (url: string) => {
    const count = new URL(url).searchParams.get('latitude')!.split(',').length;
    return Array.from({ length: count }, () => ({
      latitude: 47,
      longitude: 11,
      elevation: 1000,
      hourly: { time: ['2026-12-30T11:00', ...times], cloud_cover: [10, 20, 30] },
    }));
  };

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('requests the same whole-Alps points once, within one Open-Meteo call per point', async () => {
    const fetchMock = vi.fn(async (url: string) => ({ ok: true, json: async () => respond(url) }));
    vi.stubGlobal('fetch', fetchMock);
    const service = new CloudGridService();
    await Promise.all([service.ensure(base), service.ensure(base)]);
    await service.ensure(base);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const query = new URL(fetchMock.mock.calls[0][0]).searchParams;
    expect(query.get('hourly')!.split(',').length).toBeLessThanOrEqual(10);
    const lngs = query.get('longitude')!.split(',').map(Number);
    const lats = query.get('latitude')!.split(',').map(Number);
    expect([Math.min(...lngs), Math.min(...lats), Math.max(...lngs), Math.max(...lats)]).toEqual(
      ALPS_WEATHER_BBOX
    );
  });

  it('matches hours by time, not by position, and takes level heights from the base grid', async () => {
    vi.stubGlobal('fetch', async (url: string) => ({ ok: true, json: async () => respond(url) }));
    const service = new CloudGridService();
    await service.ensure(base);
    const { grid, hourIdx } = service.resolve(base, 1);
    expect(grid.id).toBe('alps-cloud');
    expect(grid.times[hourIdx]).toBe(base.times[1]);
    expect(grid.points[0].cloudTotal[hourIdx]).toBe(30);
    expect(grid.points[0].gh850[hourIdx]).toBeCloseTo(1500, 0);
  });

  it('falls back to the base grid when the request fails', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 429 }));
    const service = new CloudGridService();
    await service.ensure(base);
    expect(service.isSettled()).toBe(true);
    expect(service.resolve(base, 1)).toEqual({ grid: base, hourIdx: 1 });
  });
});
