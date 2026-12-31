import { describe, expect, it } from 'vitest';
import type { DemTile } from '../data/dem';
import { sliderTimeToUtc, sunDirection, sunPointAt } from '../data/sun';
import { ShadowTerrainLoader, sunShareAt, SunPointReader, worldPosition } from '../data/sun-shadow';

const RAD = Math.PI / 180;

function sunAt(date: string, hour: number, lat: number, lng: number) {
  const { east, north, tanHeight } = sunDirection(sunPointAt(sliderTimeToUtc(date, hour)), lng * RAD, lat * RAD);
  return { azimuth: (Math.atan2(east, north) / RAD + 360) % 360, height: Math.atan(tanHeight) / RAD };
}

describe('position of the sun', () => {
  it('reads the slider as local time, in winter and in summer', () => {
    expect(new Date(sliderTimeToUtc('2027-01-01', 12.5)).toISOString()).toBe('2027-01-01T11:30:00.000Z');
    expect(new Date(sliderTimeToUtc('2027-07-01', 0)).toISOString()).toBe('2027-06-30T22:00:00.000Z');
    expect(new Date(sliderTimeToUtc('2027-03-28', 12)).toISOString()).toBe('2027-03-28T10:00:00.000Z');
  });

  it('is highest in the south at the known height of the solstices', () => {
    // 90 degrees less the latitude, plus or less the tilt of the earth's axis
    for (const [date, tilt, noon] of [['2026-12-21', -23.44, 12.2], ['2027-06-21', 23.44, 13.27]] as const) {
      const { azimuth, height } = sunAt(date, noon, 47.27, 11.4);
      expect(Math.abs(azimuth - 180)).toBeLessThan(1.5);
      expect(Math.abs(height - (90 - 47.27 + tilt))).toBeLessThan(0.1);
    }
  });

  it('rises and sets when the almanac says so', () => {
    // Without mountains, for the centre of the sun a little below the horizon
    const crossing = (date: string, from: number, to: number) => {
      let [a, b] = [from, to];
      const rising = sunAt(date, from, 47.27, 11.4).height < 0;
      for (let i = 0; i < 30; i++) {
        const mid = (a + b) / 2;
        if (sunAt(date, mid, 47.27, 11.4).height < -0.27 === rising) a = mid;
        else b = mid;
      }
      return a;
    };
    // Day length at the equinox: 12 hours and about 10 minutes
    expect(crossing('2027-03-20', 12, 22) - crossing('2027-03-20', 2, 12)).toBeCloseTo(12.17, 1);
    // Shortest day at 47.3 degrees north: 8 h 27 min
    expect(crossing('2026-12-21', 12, 22) - crossing('2026-12-21', 2, 12)).toBeCloseTo(8.45, 1);
  });
});

/** Flat ground at 1000 m with a wall of 2000 m along a meridian or parallel. */
const walled = (isWall: (lng: number, lat: number) => boolean) => async (z: number, x: number, y: number): Promise<DemTile> => {
  const elevations = new Float32Array(512 * 512);
  for (let j = 0; j < 512; j++) {
    const lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + (j + 0.5) / 512)) / 2 ** z))) / RAD;
    for (let i = 0; i < 512; i++) {
      elevations[j * 512 + i] = isWall(((x + (i + 0.5) / 512) / 2 ** z) * 360 - 180, lat) ? 2000 : 1000;
    }
  }
  return { z, x, y, size: 512, elevations };
};

async function shareSouthOf(loadDem: ReturnType<typeof walled>, z: number, lat: number, hour = 12.2) {
  const { x, y } = worldPosition(11.4, lat);
  const terrain = await new ShadowTerrainLoader(loadDem).load(z, Math.floor(x * 2 ** z), Math.floor(y * 2 ** z));
  return sunShareAt(terrain, x, y, sunPointAt(sliderTimeToUtc('2026-12-21', hour)));
}

describe('shadows', () => {
  // The noon sun stands 19.3 degrees high, so a wall of 1000 m throws a shadow of 2850 m
  const wall = walled((_, lat) => lat > 47.2 && lat < 47.21);
  const north = (m: number) => 47.21 + m / 111_200;

  it('are as long as the height of the sun makes them, at every zoom', async () => {
    for (const z of [10, 11, 12, 13, 14, 15]) {
      expect(await shareSouthOf(wall, z, north(2600)), `in the shadow at zoom ${z}`).toBe(0);
      expect(await shareSouthOf(wall, z, north(3150)), `behind it at zoom ${z}`).toBe(1);
    }
    expect(await shareSouthOf(wall, 15, 47.19)).toBe(1);
  });

  it('reach over many kilometres in the evening', async () => {
    const ridge = walled((lng) => lng > 11.2 && lng < 11.22);
    // 13.6 km west of the place. The sun sets behind it when it stands lower than 4.2 degrees.
    expect(await shareSouthOf(ridge, 15, 47.3, 14.5)).toBe(1);
    expect(await shareSouthOf(ridge, 15, 47.3, 16.2)).toBe(0);
  });

  it('counts the minutes with sun at a pin', async () => {
    const read = async (loadDem: ReturnType<typeof walled>, lat: number) => {
      let done = () => {};
      const loaded = new Promise<void>((resolve) => (done = resolve));
      const reader = new SunPointReader(11.4, lat, new ShadowTerrainLoader(loadDem), done);
      expect(reader.isLoading).toBe(true);
      expect(reader.minutesOfDay('2026-12-21')).toBeNull();
      await loaded;
      return reader.minutesOfDay('2026-12-21')!.reduce((a, b) => a + b, 0) / 60;
    };
    expect(await read(walled(() => false), 47.27)).toBeCloseTo(8.4, 0);
    expect(await read(wall, north(1000))).toBeLessThan(2);
    await expect(read(async () => Promise.reject(new Error('offline')), 47.27)).rejects.toThrow();
  });
});
