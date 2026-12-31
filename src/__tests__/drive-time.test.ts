import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import roadsUrl from '../../public/drive/roads.bin?url&inline';
import { searchHomePlaces } from '../data/home-search';
import { DriveTimes, formatDrive, isClosedOn } from '../tour/drive-time';
import reference from './fixtures/drive-reference.json';

const SUMMER = '2026-07-15';
const WINTER = '2026-01-15';
const MUNICH = { name: 'München', lng: 11.5755, lat: 48.1374 };

/** The passes that are cleared all winter. */
const OPEN_PASSES: Record<string, [number, number]> = {
  Kühtai: [11.015, 47.2136],
  Arlberg: [10.2115, 47.1297],
  Reschen: [10.507, 46.834],
  Gerlos: [12.105, 47.243],
  Felbertauern: [12.49, 47.0],
  Flexen: [10.165, 47.155],
  Julier: [9.727, 46.472],
  Bernina: [10.023, 46.411],
  Simplon: [8.032, 46.249],
  Lukmanier: [8.8, 46.563],
  Maloja: [9.695, 46.401],
  Ofen: [10.292, 46.64],
  Brenner: [11.506, 47.005],
};

let file: ArrayBuffer;
const summer = new DriveTimes(async () => file);
const winter = new DriveTimes(async () => file);

beforeAll(async () => {
  file = Uint8Array.from(atob(roadsUrl.slice(roadsUrl.indexOf(',') + 1)), (c) => c.charCodeAt(0)).buffer;
  summer.setHome(MUNICH);
  winter.setHome(MUNICH);
  await Promise.all([summer.prepare(SUMMER), winter.prepare(WINTER)]);
}, 30_000);

afterEach(() => vi.unstubAllGlobals());

describe('drive times', () => {
  it('match the reference drives', async () => {
    const drives = new DriveTimes(async () => file);
    const off: number[] = [];
    const misses: string[] = [];
    for (const from of new Set(reference.pairs.map((p) => p.from))) {
      const pairs = reference.pairs.filter((p) => p.from === from);
      drives.setHome({ name: from, lng: pairs[0].fromLng, lat: pairs[0].fromLat });
      await drives.prepare(SUMMER);
      for (const p of pairs) {
        const minutes = drives.minutes(p.toLng, p.toLat) ?? Infinity;
        off.push(Math.abs(minutes / p.targetMinutes - 1));
        if (minutes < p.acceptMinMinutes || minutes > p.acceptMaxMinutes) {
          misses.push(`${p.from} to ${p.to}: ${minutes.toFixed(0)} min`);
        }
      }
    }
    expect(misses).toEqual([]);
    expect(off.sort((a, b) => a - b)[Math.floor(off.length / 2)]).toBeLessThan(0.1);
  });

  it('reach places in winter that need an open road', () => {
    // Livigno through the Munt la Schera tunnel, Andermatt from the north
    for (const to of ['Livigno', 'Andermatt']) {
      const p = reference.pairs.find((q) => q.from === 'Munich' && q.to === to)!;
      expect(winter.minutes(p.toLng, p.toLat)).toBeLessThan(p.acceptMaxMinutes);
    }
  });

  it('close mountain passes in winter only', () => {
    expect(reference.closedPasses.filter((p) => summer.minutes(p.lng, p.lat) === null)).toEqual([]);
    expect(reference.closedPasses.filter((p) => winter.minutes(p.lng, p.lat) !== null)).toEqual([]);
  });

  it('take the long way when the Timmelsjoch is closed', async () => {
    const drives = new DriveTimes(async () => file);
    drives.setHome({ name: 'Sölden', lng: 11.007, lat: 46.967 });
    const moos: [number, number] = [11.168, 46.833];
    await drives.prepare(SUMMER);
    expect(drives.minutes(...moos)).toBeLessThan(80);
    await drives.prepare(WINTER);
    expect(drives.minutes(...moos)).toBeGreaterThan(130);
  });

  it('keep the passes open that are cleared all winter', () => {
    for (const [name, place] of Object.entries(OPEN_PASSES)) {
      expect(winter.minutes(...place), name).not.toBeNull();
      expect(winter.minutes(...place)! - summer.minutes(...place)!, name).toBeLessThan(10);
    }
  });

  it('are unknown far from any road and before the home is set', async () => {
    expect(summer.minutes(8.005, 46.51)).toBeNull(); // Aletsch glacier
    expect(summer.minutes(2.35, 48.85)).toBeNull();
    expect(summer.covers(8.5417, 47.3769)).toBe(true);
    expect(summer.covers(2.35, 48.85)).toBe(false);

    const drives = new DriveTimes(async () => file);
    await drives.prepare(SUMMER);
    expect(drives.ready).toBe(false);
    drives.setHome(MUNICH);
    expect(drives.minutes(11.39, 47.27)).toBeNull();
    await drives.prepare(SUMMER);
    expect(drives.ready).toBe(true);
    drives.setHome({ name: 'Zürich', lng: 8.5417, lat: 47.3769 });
    expect(drives.ready).toBe(false);
  });

  it('answer for the newest request', async () => {
    const drives = new DriveTimes(async () => file);
    drives.setHome(MUNICH);
    const old = drives.prepare(SUMMER);
    const latest = drives.prepare(WINTER);
    await old;
    expect(drives.ready, 'the older call waits for the latest').toBe(true);
    await latest;
    const pass = reference.closedPasses[0];
    expect(drives.minutes(pass.lng, pass.lat)).toBeNull();
  });

  it('reject a missing file and load it again later', async () => {
    let broken = true;
    const page = new TextEncoder().encode('<!doctype html><html></html>').buffer as ArrayBuffer;
    const drives = new DriveTimes(async () => (broken ? page : file));
    drives.setHome(MUNICH);
    await expect(drives.prepare(SUMMER)).rejects.toThrow('not road data');
    broken = false;
    await drives.prepare(SUMMER);
    expect(drives.ready).toBe(true);
  });

  it('know closures over the turn of the year', () => {
    const season = { name: '', from: '11-01', until: '05-10' };
    expect(['2026-11-01', '2026-01-01', '2026-05-10'].every((d) => isClosedOn(season, d))).toBe(true);
    expect(isClosedOn(season, '2026-05-11')).toBe(false);
    expect(isClosedOn({ name: '', from: '01-05', until: '05-05' }, '2026-12-31')).toBe(false);
  });

  it('are shown in steps of 5 minutes', () => {
    expect([1, 34, 58, 62, 99, 124].map(formatDrive)).toEqual(['5 min', '35 min', '1 h', '1 h', '1 h 40', '2 h 05']);
  });
});

describe('home search', () => {
  const row = { name: 'Freising', admin1: 'Bayern', country: 'Deutschland', longitude: 11.7489, latitude: 48.4035 };

  it('keeps towns that a drive can start from, in the given order', async () => {
    const fetchMock = vi.fn(async (_url: string) =>
      Response.json({
        results: [
          { ...row, feature_code: 'PPLA3' },
          { ...row, name: 'Freising Airport', feature_code: 'AIRP' },
          { ...row, name: 'Paris', longitude: 2.35, latitude: 48.85, feature_code: 'PPLC' },
          { ...row, name: 'Freisinger Moos', feature_code: 'PPL' },
        ],
      })
    );
    vi.stubGlobal('fetch', fetchMock);
    const places = await searchHomePlaces(' Freising ', (lng, lat) => summer.covers(lng, lat));
    expect(places.map((p) => p.name)).toEqual(['Freising', 'Freisinger Moos']);
    expect(places[0]).toEqual({ name: 'Freising', lng: 11.7489, lat: 48.4035, subtitle: 'Bayern, Deutschland' });
    expect(fetchMock.mock.calls[0][0]).toContain('name=Freising&');
    expect(fetchMock.mock.calls[0][0]).toContain('language=de');
  });

  it('finds large cities without internet', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('offline'))));
    expect((await searchHomePlaces('munc')).map((p) => p.name)).toEqual(['München']);
    expect((await searchHomePlaces('Salz'))[0].name).toBe('Salzburg');
    expect(await searchHomePlaces('x')).toEqual([]);
  });
});
