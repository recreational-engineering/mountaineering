import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerId } from '../types';
import { forecastCheck, mean, PLACES, type Place } from './overlay-fixtures';
import { meanBelowPixels, moveTo, OVERLAYS, readOverlay, SCREENS, startSession, type Screen, type Session } from './overlay-readings';

/**
 * Zooming must not change what an overlay says about a place. This test visits five places with real
 * forecast files, terrain and bulletins, zooms in and out the way a person does, and compares what
 * every overlay draws there. It runs before each publication.
 */
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse(forecastCheck.index.createdAt) + 60_000, toFake: ['Date'] });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ZOOMS = [7, 8, 9, 11, 14];
/**
 * How far the mean over about one square kilometre may lie from the one at zoom 14: from zoom 8 on,
 * and for the whole Alps in view (zoom 7), where the forecast points are 2 km apart instead of 1 km.
 */
const TOLERANCE: Record<LayerId, [near: number, wide: number]> = {
  temp: [0.25, 0.6],
  wind: [2, 9],
  precip: [0.15, 0.5],
  'snow-height': [4, 25],
  'snow-quality': [1, 50],
  'new-snow-24': [2, 10],
  'new-snow-72': [3, 15],
  cloud: [0.15, 0.3],
  // The edge of a shadow moves by up to a pixel
  sun: [0.2, 0.3],
  slope: [3.5, 8],
  'avalanche-detail': [0.1, 0.15],
  'avalanche-official': [0, 0],
  // An edge near the place moves by up to a pixel, which is 200 m wide at zoom 8 and 400 m at zoom 7
  zones: [0.08, 0.2],
  // Every other pixel is left out at each zoom step
  'satellite-snow': [0.1, 0.25],
};

/** From this zoom on, pixels are small beside the compared square, so its edges no longer matter. */
const SMALL_PIXELS_ZOOM = 9;
/**
 * Zooming out blurs the forecast more where it changes more from one point to the next, such as in a storm or
 * after heavy snowfall. So these may also move by a share of the difference within 2 km, which fits calm and
 * stormy days alike.
 */
const FORECAST_LAYERS: LayerId[] = ['temp', 'wind', 'precip', 'snow-height', 'new-snow-24', 'new-snow-72', 'cloud'];
const SHARE_OF_DIFFERENCE = { near: 1 / 8, wide: 1 / 2 };

/** Difference between the highest and the lowest mean at the place and 2 km around it. */
async function differenceAround(id: LayerId, session: Session, { lng, lat, ...place }: Place): Promise<number> {
  const latStep = 2 / 111.2;
  const lngStep = latStep / Math.cos((lat * Math.PI) / 180);
  const spots = [-1, 0, 1].flatMap((i) => [-1, 0, 1].map((j) => ({ ...place, lng: lng + i * lngStep, lat: lat + j * latStep })));
  // The recorded terrain does not reach that far at a closer zoom
  const means = await Promise.all(spots.map(async (spot) => mean(await readOverlay(id, session, spot, 11))));
  return Math.max(...means) - Math.min(...means);
}

/**
 * These end abruptly, at bare ground and at the foot of steep slopes. That edge moves by up to a pixel, so they
 * are compared with everything that lies up to a pixel beside.
 */
const LAYERS_WITH_EDGES: LayerId[] = ['snow-quality', 'avalanche-detail'];

/** Means in full detail for the place and for the spots one pixel of a zoom beside it. */
async function pixelBeside(id: LayerId, session: Session, place: Place, zoom: number): Promise<number[]> {
  const lngStep = 360 / (512 * 2 ** zoom);
  const latStep = lngStep * Math.cos((place.lat * Math.PI) / 180);
  const steps = [-1, 0, 1].flatMap((i) => [-1, 0, 1].map((j) => [i * lngStep, j * latStep]));
  return Promise.all(
    steps.map(async ([dLng, dLat]) =>
      mean(await readOverlay(id, session, { ...place, lng: place.lng + dLng, lat: place.lat + dLat }, zoom < SMALL_PIXELS_ZOOM ? 12 : 14))
    )
  );
}

describe.each(PLACES)('Zooming at $name', (place) => {
  it.each(Object.keys(SCREENS) as Screen[])('keeps what every overlay shows, on a %s', async (screen) => {
    const [innerWidth, innerHeight] = SCREENS[screen];
    vi.stubGlobal('innerWidth', innerWidth);
    vi.stubGlobal('innerHeight', innerHeight);
    const session = await startSession();
    const readings = new Map<LayerId, Map<number, number[]>>(OVERLAYS.map((id) => [id, new Map()]));
    for (const zoom of ZOOMS) {
      await moveTo(session, place, zoom, screen);
      for (const id of OVERLAYS) readings.get(id)!.set(zoom, await readOverlay(id, session, place, zoom));
    }
    for (const id of OVERLAYS) {
      const at = readings.get(id)!;
      const reference = mean(at.get(14)!);
      expect(reference, id).not.toBeNaN();
      const difference = FORECAST_LAYERS.includes(id) ? await differenceAround(id, session, place) : 0;
      for (const zoom of ZOOMS) {
        const [near, wide] = TOLERANCE[id];
        const limit =
          zoom >= 8 ? Math.max(near, difference * SHARE_OF_DIFFERENCE.near) : Math.max(wide, difference * SHARE_OF_DIFFERENCE.wide);
        const shown = mean(at.get(zoom)!);
        const sameGround = zoom < SMALL_PIXELS_ZOOM && id !== 'avalanche-official' ? await meanBelowPixels(id, session, place, zoom) : reference;
        const finest = LAYERS_WITH_EDGES.includes(id) ? await pixelBeside(id, session, place, zoom) : [sameGround];
        const change = Math.max(0, shown - Math.max(...finest), Math.min(...finest) - shown);
        expect(change, `${id} at zoom ${zoom}`).toBeLessThanOrEqual(limit);
      }
    }
    // Zooming out again must show the same as zooming in did, and coming back exactly the same
    for (const zoom of [9, 14]) {
      await moveTo(session, place, zoom, screen);
      for (const id of OVERLAYS) {
        const before = readings.get(id)!.get(zoom)!;
        const again = await readOverlay(id, session, place, zoom);
        const largest = Math.max(...again.map((v, i) => Math.abs(v - before[i])));
        expect(largest, `${id} back at zoom ${zoom}`).toBeLessThan(1e-3);
      }
    }
  }, 30_000);

  it('shows the same on a phone, on a desktop and after moving the map', async () => {
    const straight = await startSession();
    await moveTo(straight, place, 12, 'desktop');
    const moved = await startSession();
    await moveTo(moved, { ...place, lng: place.lng - 0.4, lat: place.lat + 0.2 }, 10, 'phone');
    await moveTo(moved, { ...place, lng: place.lng + 0.02 }, 12, 'phone');
    for (const id of OVERLAYS) {
      const [a, b] = await Promise.all([straight, moved].map((s) => readOverlay(id, s, place, 12)));
      expect(Math.max(...a.map((v, i) => Math.abs(v - b[i]))), id).toBeLessThan(1e-3);
    }
  }, 30_000);
});

describe('Forecast files of different detail', () => {
  it('hold averages of the finest one, so that zooming only sharpens the picture', async () => {
    const { files } = await startSession();
    const { date, index } = forecastCheck;
    await files.refresh();
    const finest = index.days.find((d) => d.date === date)!.finest;
    await files.loadTiles(
      Object.keys(forecastCheck.files).flatMap((key) => {
        const [, level, x, y] = key.replace('.bin', '').split('/');
        return y === undefined ? [] : [{ date, level: +level, x: +x, y: +y }];
      })
    );
    const rounding = { seaLevelTemp: 0.25, water: 0.15, speed: 0.6, cloud: 1.1, depth: 6, fresh24: 2, fresh72: 3 };
    // These are no plain averages, see `coarser_sharp`, but never leave the range of the finer points
    const sharper = ['seaLevelTemp', 'depth', 'fresh24', 'fresh72'];
    let compared = 0;
    for (const { lng, lat } of PLACES) {
      for (let level = 4; level <= finest; level++) {
        const step = 1 << (7 - level);
        const x = Math.round((((lng - 4.5) / 13) * 1024) / step / 2) * step * 2;
        const y = Math.round((((lat - 43.5) / 5) * 640) / step / 2) * step * 2;
        for (const [value, tolerance] of Object.entries(rounding) as Array<[keyof typeof rounding, number]>) {
          const around = [[-1, 1], [0, 2], [1, 1]].flatMap(([dy, wy]) =>
            [[-1, 1], [0, 2], [1, 1]].map(([dx, wx]) => ({
              finer: files.read(value, date, level, x + dx * step, y + dy * step)![12],
              weight: (wx * wy) / 16,
            }))
          );
          const average = around.reduce((sum, { finer, weight }) => sum + finer * weight, 0);
          const coarse = files.read(value, date, level - 1, x, y)![12];
          if (sharper.includes(value)) {
            const finer = around.map((p) => p.finer);
            expect(coarse, `${value} at level ${level}`).toBeGreaterThan(Math.min(...finer) - tolerance);
            expect(coarse, `${value} at level ${level}`).toBeLessThan(Math.max(...finer) + tolerance);
            compared++;
            continue;
          }
          expect(Math.abs(coarse - average), `${value} at level ${level}`).toBeLessThan(tolerance);
          compared++;
        }
      }
    }
    expect(compared).toBeGreaterThan(50);
  });
});
