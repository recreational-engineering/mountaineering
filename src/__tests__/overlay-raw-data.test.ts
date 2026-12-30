import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLOUD_ABOVE_RED_RGBA,
  CLOUD_CLEAR_GREEN_RGBA,
  EAWS_DANGER_SCALE,
  groundTempToRgba,
  precipSkyToRgba,
} from '../config/scales';
import { cloudPinValue } from '../data/pin-values';
import { lngLatToTilePixel, metersPerPixelAtLat } from '../data/dem';
import { computeSlabs1LR } from '../data/slabs';
import { deriveSnowQualitySeries } from '../data/snow-quality';
import { loadTerrainWindow, renderSurfaceTile, windTerrainFactor } from '../data/surface-tile';
import type { LayerId } from '../types';
import { forecastCheck, mean, PLACES, spotsAround, terrainAt, type Place, type RawCell } from './overlay-fixtures';
import { bulletins, moveTo, OVERLAYS, readOverlay, startSession, type Session } from './overlay-readings';

/**
 * Compares what every overlay draws at five places with untouched source data: the cells of the
 * weather model next to the place, the terrain heights and the avalanche bulletins. Before each
 * publication the deployment runs this on the forecast that it is about to publish.
 */
const { date } = forecastCheck;
const HOURS = PLACES[0].checks.map((c) => c.hour);
const LAPSE = 0.0065;
const time = (hour: number) => `${date}T${String(hour).padStart(2, '0')}:00`;

let session: Session;
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse(forecastCheck.index.createdAt) + 60_000, toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function expectWithin(value: number, raw: number[], tolerance: number, what: string) {
  expect(value, what).toBeGreaterThanOrEqual(Math.min(...raw) - tolerance);
  expect(value, what).toBeLessThanOrEqual(Math.max(...raw) + tolerance);
}

/** One drawn pixel of the finest zoom, and the terrain below it. */
async function pixel(place: Place, layer: 'temp' | 'wind' | 'precip' | 'snow-height' | 'snow-quality', hour: number) {
  const z = 14;
  const { x, y, px, py } = lngLatToTilePixel(place.lng, place.lat, z, 256);
  const terrain = await loadTerrainWindow(layer, z, x, y, terrainAt(place.name));
  const { values, rgba } = renderSurfaceTile({ layer, z, x, y, time: time(hour), store: session.surface, terrain });
  const p = py * 256 + px;
  const width = 256 + 2 * (terrain?.halo ?? 0);
  return {
    value: values[p],
    color: Array.from(rgba.subarray(p * 4, p * 4 + 4)),
    groundM: terrain ? terrain.elevations[(py + terrain.halo) * width + px + terrain.halo] : NaN,
    windFactor: (fromDeg: number) => windTerrainFactor(terrain!, px, py, fromDeg),
  };
}

type Check = (place: Place, cells: RawCell[], hour: number) => Promise<void> | void;

/** One check for every overlay of the app. The type does not allow to leave one out. */
const CHECKS: Record<LayerId, Check> = {
  temp: async (place, cells, hour) => {
    const { value, color, groundM } = await pixel(place, 'temp', hour);
    const raw = cells.filter((c) => c.height !== null).map((c) => c.temp + LAPSE * (c.height! - groundM));
    expectWithin(value, raw, 0.7, 'temperature at the height of the ground');
    groundTempToRgba(value).forEach((c, i) => expect(Math.abs(c - color[i])).toBeLessThanOrEqual(3));
  },
  wind: async (place, cells, hour) => {
    const east = mean(cells.map((c) => c.u));
    const north = mean(cells.map((c) => c.v));
    const fromDeg = session.surface.sampleWindFromDeg(place.lng, place.lat, time(hour))!;
    const { value, windFactor } = await pixel(place, 'wind', hour);
    const kmh = value / windFactor(fromDeg);
    const speeds = [...cells.map((c) => Math.hypot(c.u, c.v)), Math.hypot(east, north)];
    expectWithin(kmh, speeds.map((v) => v * 3.6), 1.5, 'wind speed without the effect of the terrain');
    if (Math.hypot(east, north) > 0.7 * Math.max(...speeds)) {
      const raw = (Math.atan2(-east, -north) * 180) / Math.PI;
      const turn = Math.abs(((fromDeg - raw + 540) % 360) - 180);
      expect(turn, 'wind direction').toBeLessThan(35);
    }
  },
  precip: async (place, cells, hour) => {
    const { value, color } = await pixel(place, 'precip', hour);
    expectWithin(value, cells.map((c) => c.water), 0.1, 'precipitation');
    const at = (field: 'cloud' | 'snow' | 'lightning') =>
      session.surface.sample(field, place.lng, place.lat, time(hour))!.value;
    expectWithin(at('cloud'), cells.map((c) => c.cloud), 1, 'cloud');
    expectWithin(at('lightning'), cells.map((c) => Number(c.cape >= 800)), 0.01, 'lightning');
    const groundM = (await pixel(place, 'temp', hour)).groundM;
    const limits = cells.map((c) => c.snowLimit ?? 0);
    if (groundM > Math.max(...limits) + 500) expect(at('snow'), 'all of it is snow').toBeCloseTo(value, 0);
    if (groundM < Math.min(...limits) - 500) expect(at('snow'), 'none of it is snow').toBeLessThan(0.06 + value * 0.05);
    const sky = { mmh: value, cloudPct: at('cloud'), snowMmh: at('snow'), lightning: at('lightning') };
    precipSkyToRgba(sky).forEach((c, i) => expect(Math.abs(c - color[i])).toBeLessThanOrEqual(4));
  },
  'snow-height': async (place, cells, hour) => {
    const { value } = await pixel(place, 'snow-height', hour);
    const cm = cells.map((c) => c.depth * 100);
    expectWithin(value, cm, 1 + Math.max(...cm) * 0.02, 'snow height');
  },
  'snow-quality': async (place, _, hour) => {
    // The recorded history ends at noon
    if (hour !== 12) return;
    const { groundM: placeM } = await pixel(place, 'temp', 12);
    // Rain or snow depends on the height, and the forecast points around a place stand higher or lower
    const score = (k: number, groundM: number) => {
      const hours = place.history.map((cells) => cells[k]);
      const snowShare = ([, , , limit]: (typeof hours)[number]) =>
        Math.max(0, Math.min(1, (groundM - (limit ?? 0) + 200) / 400));
      const series = (f: (h: (typeof hours)[number]) => number) => Float32Array.from(hours, f);
      const { snowQuality } = deriveSnowQualitySeries(
        series((h) => h[4] * 100),
        series((h) => h[2] * snowShare(h) * 0.7),
        series((h) => h[2] * (1 - snowShare(h))),
        series((h) => h[0] + LAPSE * ((h[1] ?? groundM) - groundM))
      );
      return snowQuality[hours.length - 1];
    };
    const scores = [0, 1, 2, 3].flatMap((k) => [-300, 0, 300, 600].map((m) => score(k, placeM + m)));
    expectWithin((await pixel(place, 'snow-quality', 12)).value, scores, 15, 'snow quality');
  },
  cloud: (place, cells, hour) => {
    const field = session.clouds.getField(null, time(hour));
    const { cloudsAround } = place.checks.find((c) => c.hour === hour)!;
    const drawn = session.files.cloudColumns(date, hour)!(
      Math.round(((place.lng - 4.5) / 13) * 256),
      Math.round(((place.lat - 43.5) / 5) * 160)
    )!;
    const kinds = ['low', 'mid', 'high'] as const;
    // Sorted by distance for each model, so the first ones lie within about 3 km
    const near = (k: number) => [...cells.map((c) => c[kinds[k]]), ...cloudsAround.filter((_, i) => i % 36 < 9).map((c) => c[k])];
    kinds.forEach((kind, k) => {
      expectWithin(drawn[kind] * 100, [...near(k), ...cloudsAround.map((c) => c[k])], 3, `${kind} cloud`);
      expect(Math.abs(drawn[kind] * 100 - mean(near(k))), `${kind} cloud, compared with the mean`).toBeLessThan(45);
    });
    // Below a closed sky all is red, below a clear one all is green
    const cover = Math.max(...kinds.map((_, k) => mean([...near(k), ...cloudsAround.map((c) => c[k])])));
    const pins = spotsAround(place, 400, 5).map(([lng, lat]) => cloudPinValue(field, lng, lat, 0)!.color);
    const css = ([r, g, b]: readonly number[]) => `rgb(${r}, ${g}, ${b})`;
    if (cover > 98) expect(new Set(pins)).toEqual(new Set([css(CLOUD_ABOVE_RED_RGBA)]));
    if (cover < 1) expect(new Set(pins)).toEqual(new Set([css(CLOUD_CLEAR_GREEN_RGBA)]));
  },
  slope: async (place) => {
    const { drawn, raw } = await slopesAt('slope', place);
    const off = drawn.map((v, i) => Math.abs(v - raw[i]));
    expect(Math.abs(mean(drawn) - mean(raw)), 'mean slope').toBeLessThan(0.7);
    expect([...off].sort((a, b) => a - b)[Math.floor(off.length * 0.9)], 'slope at nearly every spot').toBeLessThan(3);
  },
  'avalanche-detail': async (place) => {
    const { drawn, raw, danger } = await slopesAt('avalanche-detail', place);
    const [level] = rawDanger(place);
    if (level === 0) return void expect(Math.max(...drawn)).toBe(0);
    // Nothing is rated on gentle ground, and steep ground gets the exposure of its danger level
    if (Math.max(...raw) < 20) expect(Math.max(...drawn)).toBe(0);
    const steep = drawn.filter((_, i) => raw[i] > 35 && raw[i] < 60 && danger[i] > 0);
    if (steep.length < 40) return;
    expect(steep.filter((v) => v > 0).length / steep.length, 'share of steep ground that is rated').toBeGreaterThan(0.95);
    const { exposureScore: highest } = computeSlabs1LR({ msa40Deg: 40, elevationM: 3000, dangerLevel: Math.min(5, level + 0.4), dceM: 0, aof: 1 });
    expect(mean(steep)).toBeLessThanOrEqual(highest + 0.05);
  },
  'avalanche-official': (place) => {
    const [level, region] = rawDanger(place);
    const shown = session.avalanche.lookupAtPoint(place.lng, place.lat)!;
    expect(shown.regionId).toBe(region);
    expect(shown.maxLevel).toBe(level);
    expect(shown.fillColor).toBe(EAWS_DANGER_SCALE[level].color);
  },
};

/** Warning region of each place, looked up on the map of the European Avalanche Warning Services. */
const REGIONS: Record<string, [group: string, region: string]> = {
  Zugspitze: ['DE-BY', 'DE-BY-30'],
  Innsbruck: ['AT-07', 'AT-07-14-04'],
  Aachensee: ['AT-07', 'AT-07-04-02'],
  Kitzsteinhorn: ['AT-05', 'AT-05-10'],
  Matterhorn: ['CH', 'CH-4222'],
};
const DANGER = ['no_rating', 'low', 'moderate', 'considerable', 'high', 'very_high'];

/** Highest danger level that the untouched bulletin gives for the region of a place. */
function rawDanger(place: Place): [level: number, region: string] {
  const [group, region] = REGIONS[place.name];
  type Raw = { regions: Array<{ regionID: string }>; dangerRatings?: Array<{ mainValue: string }> };
  const own = (bulletins[group] as Raw[]).filter((b) => b.regions.some((r) => r.regionID === region));
  const last = own[own.length - 1];
  return [Math.max(0, ...(last?.dangerRatings ?? []).map((r) => DANGER.indexOf(r.mainValue))), region];
}

/** What a layer draws at spots around a place, and the slope there. */
async function slopesAt(id: 'slope' | 'avalanche-detail', place: Place) {
  const drawn = await readOverlay(id, session, place, 14, 12, 300);
  const raw = await planeFits(place, 300);
  // Next to the edge of a terrain tile there is nothing to lay the plane through
  const known = raw.map((_, i) => i).filter((i) => !Number.isNaN(raw[i]));
  expect(known.length).toBeGreaterThan(raw.length * 0.9);
  const spots = spotsAround(place, 300);
  const danger = spots.map(([lng, lat]) => session.avalanche.lookupAtPoint(lng, lat)?.maxLevel ?? 0);
  return { drawn: known.map((i) => drawn[i]), raw: known.map((i) => raw[i]), danger: known.map((i) => danger[i]) };
}

/** Slope at each spot from a plane laid through the 3 x 3 nearest terrain heights by least squares. */
async function planeFits(place: Place, halfM: number): Promise<number[]> {
  const z = 13;
  return Promise.all(
    spotsAround(place, halfM).map(async ([lng, lat]) => {
      const { x, y, px, py } = lngLatToTilePixel(lng, lat, z, 512);
      const { elevations } = await terrainAt(place.name)(z, x, y);
      let [east, south] = [0, 0];
      for (let j = -1; j <= 1; j++) {
        for (let i = -1; i <= 1; i++) {
          const h = elevations[(py + j) * 512 + px + i];
          east += (h * i) / 6;
          south += (h * j) / 6;
        }
      }
      return (Math.atan(Math.hypot(east, south) / metersPerPixelAtLat(lat, z, 512)) * 180) / Math.PI;
    })
  );
}

it('has no lasting error in the clouds over all places and hours', async () => {
  session = await startSession();
  await session.clouds.ensureView([PLACES[0].lng, PLACES[0].lat], 10, [date]);
  for (const [k, kind] of (['low', 'mid', 'high'] as const).entries()) {
    const errors = PLACES.flatMap((place) =>
      place.checks.map(({ hour, cells, cloudsAround }) => {
        const x = Math.round(((place.lng - 4.5) / 13) * 256);
        const y = Math.round(((place.lat - 43.5) / 5) * 160);
        const raw = [...cells.map((c) => c[kind]), ...cloudsAround.filter((_, i) => i % 36 < 9).map((c) => c[k])];
        return session.files.cloudColumns(date, hour)!(x, y)![kind] * 100 - mean(raw);
      })
    );
    expect(Math.abs(mean(errors)), kind).toBeLessThan(12);
    expect(mean(errors.map(Math.abs)), kind).toBeLessThan(20);
  }
});

describe.each(PLACES)('Raw data at $name', (place) => {
  beforeEach(async () => {
    session = await startSession();
    await moveTo(session, place, 13, 'desktop');
  });

  it.each(OVERLAYS)('%s shows what its source says', async (id) => {
    for (const hour of HOURS) {
      await CHECKS[id](place, place.checks.find((c) => c.hour === hour)!.cells, hour);
    }
  }, 20_000);
});
