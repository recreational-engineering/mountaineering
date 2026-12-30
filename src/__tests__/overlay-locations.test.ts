import { describe, expect, it } from 'vitest';
import { groundTempToRgba, precipSkyToRgba, windSpeedToRgba } from '../config/scales';
import { lngLatToTilePixel, type DemTile } from '../data/dem';
import { loadTerrainWindow, renderSurfaceTile, windTerrainFactor } from '../data/surface-tile';
import {
  FINEST_LEVEL,
  LAPSE_C_PER_M,
  latticeToLngLat,
  parseSurfaceNode,
  SurfaceWeatherStore,
  type RawSurfaceResponse,
  type SurfaceLayerId,
} from '../data/surface-weather';
import recorded from './fixtures/overlay-locations.json';

/**
 * Real Open-Meteo answers and real terrain for five mountains, recorded by
 * scripts/record-overlay-fixtures.mjs. `nodes` feed the overlay the way the app
 * does. `checks` are separate API answers for the location and for a point 600 m
 * to each side of it. The overlay never sees them, so they show whether it draws
 * what the forecast says for that mountain face.
 */
interface Fixture {
  time: string;
  locations: Array<{
    name: string;
    lat: number;
    lng: number;
    nodes: Array<{ x: number; y: number; raw: RawSurfaceResponse }>;
    checks: Array<{ lng: number; lat: number; raw: RawSurfaceResponse }>;
    dem: Array<{ z: number; gx: number; gy: number; size: number; heights: string }>;
  }>;
}
const fixture = recorded as unknown as Fixture;
// The first recording holds the API's surface temperature instead of the 2 m temperature. The API
// adjusts both to the point's altitude in the same way, so it checks the same calculation until
// `npm run data:overlay-fixtures` replaces it.
for (const { raw } of fixture.locations.flatMap((l) => [...l.nodes, ...l.checks])) {
  const hourly = raw.hourly as Record<string, Array<number | null>>;
  hourly.temperature_2m ??= hourly.soil_temperature_0cm;
}
type Location = Fixture['locations'][number];

const { time } = fixture;
const first = (raw: RawSurfaceResponse, key: 'temperature_2m' | 'precipitation' | 'wind_speed_10m' | 'wind_direction_10m') =>
  raw.hourly![key]![0] as number;

function storeFor(loc: Location): SurfaceWeatherStore {
  const store = new SurfaceWeatherStore();
  for (const n of loc.nodes) store.putNode(n.x, n.y, parseSurfaceNode(n.raw, Date.now())!);
  return store;
}

/** Serves the recorded terrain square; everything outside it is NaN. */
function demLoader(loc: Location) {
  return async (z: number, x: number, y: number): Promise<DemTile> => {
    const crop = loc.dem.find((d) => d.z === z);
    if (!crop) throw new Error(`terrain zoom ${z} was not recorded`);
    const bytes = Uint8Array.from(atob(crop.heights), (c) => c.charCodeAt(0));
    const heights = new Int16Array(bytes.buffer);
    const elevations = new Float32Array(256 * 256).fill(NaN);
    for (let j = 0; j < crop.size; j++) {
      for (let i = 0; i < crop.size; i++) {
        const px = crop.gx + i - x * 256;
        const py = crop.gy + j - y * 256;
        if (px >= 0 && py >= 0 && px < 256 && py < 256) {
          elevations[py * 256 + px] = heights[j * crop.size + i];
        }
      }
    }
    return { z, x, y, size: 256, elevations };
  };
}

async function drawn(loc: Location, layer: SurfaceLayerId, z: number, at: { lng: number; lat: number }) {
  const { x, y, px, py } = lngLatToTilePixel(at.lng, at.lat, z, 256);
  const load = demLoader(loc);
  const terrain = await loadTerrainWindow(layer, z, x, y, load);
  const heights = await loadTerrainWindow('temp', z, x, y, load);
  const tile = renderSurfaceTile({ layer, z, x, y, time, store: storeFor(loc), terrain });
  const p = py * 256 + px;
  return {
    value: tile.values[p],
    rgba: Array.from(tile.rgba.slice(p * 4, p * 4 + 4)),
    elevation: heights!.elevations[p],
    terrain,
    px,
    py,
  };
}

const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)];

/** Drawn value minus the API's answer, on equal terms for height and terrain weighting. */
async function errorsAt(loc: Location, z: number, check: Location['checks'][number]) {
  const [temp, precip, wind] = await Promise.all(
    (['temp', 'precip', 'wind'] as const).map((layer) => drawn(loc, layer, z, check))
  );
  // The API answers for its own 90 m terrain height, the overlay for the drawn pixel
  const rawTemp =
    first(check.raw, 'temperature_2m') +
    LAPSE_C_PER_M * (check.raw.elevation! - temp.elevation);
  const factor = windTerrainFactor(wind.terrain!, wind.px, wind.py, first(check.raw, 'wind_direction_10m'));
  expect(factor).toBeGreaterThanOrEqual(0.5);
  expect(factor).toBeLessThanOrEqual(1.5);
  return {
    temp: temp.value - rawTemp,
    precip: precip.value - first(check.raw, 'precipitation'),
    wind: wind.value / factor - first(check.raw, 'wind_speed_10m'),
  };
}

describe.each(fixture.locations)('Overlay at $name matches the raw forecast', (loc) => {
  it('is built from points about 1 km apart', () => {
    const store = storeFor(loc);
    expect(store.sample('temp', loc.lng, loc.lat, time)!.level).toBe(FINEST_LEVEL);
  });

  it('equals the raw answer at every forecast point', () => {
    const store = storeFor(loc);
    const has = (x: number, y: number) => loc.nodes.some((n) => n.x === x && n.y === y);
    // Points on the rim of the recorded square fade into the wider forecast on purpose
    const inner = loc.nodes.filter((n) =>
      [-1, 0, 1].every((dx) => [-1, 0, 1].every((dy) => has(n.x + dx, n.y + dy)))
    );
    expect(inner).toHaveLength(4);
    for (const n of inner) {
      const { lng, lat } = latticeToLngLat(n.x, n.y);
      const temp = store.sample('temp', lng, lat, time)!;
      expect(temp.value - LAPSE_C_PER_M * n.raw.elevation!).toBeCloseTo(first(n.raw, 'temperature_2m'), 1);
      expect(store.sample('precip', lng, lat, time)!.value).toBeCloseTo(first(n.raw, 'precipitation'), 1);
      expect(store.sample('wind', lng, lat, time)!.value).toBeCloseTo(first(n.raw, 'wind_speed_10m'), 1);
    }
  });

  it.each([10, 12, 14, 15])('draws the separately requested forecast at zoom %i', async (z) => {
    const err = await errorsAt(loc, z, loc.checks[0]);
    expect(Math.abs(err.temp)).toBeLessThan(1.5);
    expect(Math.abs(err.precip)).toBeLessThan(0.15);
    expect(Math.abs(err.wind)).toBeLessThan(1.6);
  });

  it('matches the forecast on each side of the mountain', async () => {
    const errors = await Promise.all(loc.checks.map((c) => errorsAt(loc, 14, c)));
    for (const layer of ['temp', 'precip', 'wind'] as const) {
      const abs = errors.map((e) => Math.abs(e[layer]));
      expect(median(abs), `${layer} median`).toBeLessThan({ temp: 1.2, precip: 0.12, wind: 0.5 }[layer]);
      // Largest near lakes and where the forecast model switches cell between two points
      expect(Math.max(...abs), `${layer} worst`).toBeLessThan({ temp: 3.5, precip: 0.2, wind: 4 }[layer]);
    }
  });

  it('keeps the same reading from zoom 12 to 15', async () => {
    for (const layer of ['temp', 'precip', 'wind'] as const) {
      const values = await Promise.all([12, 14, 15].map(async (z) => (await drawn(loc, layer, z, loc)).value));
      expect(Math.max(...values) - Math.min(...values), layer).toBeLessThan(0.75);
    }
  });

  it('paints the legend color of the value it draws', async () => {
    const store = storeFor(loc);
    const read = (field: 'cloud' | 'snow' | 'lightning') =>
      store.sample(field, loc.lng, loc.lat, time)?.value ?? NaN;
    const precipColor = (mmh: number) =>
      precipSkyToRgba({ mmh, cloudPct: read('cloud'), snowMmh: read('snow'), lightning: read('lightning') });
    const scale = { temp: groundTempToRgba, precip: precipColor, wind: windSpeedToRgba };
    for (const layer of ['temp', 'precip', 'wind'] as const) {
      const got = await drawn(loc, layer, 14, loc);
      scale[layer](got.value).forEach((c, i) => {
        expect(Math.abs(c - got.rgba[i]), `${layer} channel ${i}`).toBeLessThanOrEqual(3);
      });
    }
  });
});
