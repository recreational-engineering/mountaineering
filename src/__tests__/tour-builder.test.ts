// @ts-expect-error the app itself has no Node types
import { readFileSync, existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadGoals, searchGoals } from '../data/goal-search';
import type { SeasonMode } from '../types';
import { DriveTimes } from '../tour/drive-time';
import { TourBuilder } from '../tour/tour-builder';
import { TrailNetwork } from '../tour/trail-network';

const buffer = (path: string) => {
  const data = readFileSync(path);
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
};
const loadTile = async (x: number, y: number) => {
  const path = `public/trails/${x}/${y}.bin`;
  return existsSync(path) ? buffer(path) : null;
};
const MUNICH = { name: 'Munich', lng: 11.5755, lat: 48.1374 };

describe('Adding a tour without a GPX file', () => {
  const drives = new DriveTimes(async () => buffer('public/drive/roads.bin'));
  beforeAll(async () => {
    drives.setHome(MUNICH);
    await drives.prepare('2027-01-02');
    await loadGoals(async () => buffer('public/trails/goals.bin'));
  });
  const builder = (season: SeasonMode) =>
    new TourBuilder({
      network: new TrailNetwork(loadTile),
      season: () => season,
      drivesReady: async () => undefined,
      driveMinutes: (lng, lat) => drives.minutes(lng, lat),
      elevationAt: async () => 1000,
      onChange: () => undefined,
    });

  it('offers complete routes to a named hut, with drive times, and saves the chosen one', async () => {
    const [hut] = await searchGoals('olpererhütte');
    const b = builder('summer');
    await b.setGoal(hut);
    expect(b.options.length).toBeGreaterThan(1);
    for (const o of b.options) {
      expect(b.driveTo(o)).toBeGreaterThan(100);
      expect(b.driveTo(o)).toBeLessThan(260);
      expect(o.minutes).toBeGreaterThan(120);
    }
    b.choose(1);
    const tour = b.build()!;
    expect(tour.name).toBe('Olpererhütte');
    expect(tour.attributes).toEqual(['hike', 'hut']);
    expect(tour.route?.isOutAndBack).toBe(true);
    expect(tour.waypoints.at(-1)!.elevation).toBeGreaterThan(2350);
    expect(tour.waypoints.at(-1)!.elevation).toBeLessThan(2430);
    // About 100 of them have to fit into the storage of a browser, 5 MB
    expect(JSON.stringify(tour).length).toBeLessThan(45_000);
  });

  it('suggests routes to a tapped waypoint, takes another start from a tap, and goes back', async () => {
    const b = builder('winter');
    b.start();
    // Lampsenspitze above Praxmar
    const [peak] = await searchGoals('Lampsenspitze', { lng: 11.1, lat: 47.1 });
    await b.tapMap(peak.lng, peak.lat);
    await b.suggestRoutes();
    expect(b.goal?.name).toBe('Lampsenspitze');
    expect(b.options[0].plan.skiShare).toBeGreaterThan(0.5);
    const before = b.options.length;
    const other = b.options[0].plan.line[Math.floor(b.options[0].plan.line.length / 3)];
    await b.tapMap(other[0], other[1]);
    expect(b.options).toHaveLength(before + 1);
    expect(b.chosen).toBe(0);
    expect(b.options[0].plan.distanceM).toBeLessThan(b.options[1].plan.distanceM);

    await b.editWaypoints();
    expect(b.mode).toBe('tap');
    expect(b.taps.map((p) => p.name)).toEqual(['Lampsenspitze']);
    expect(b.options).toEqual([]);
  });

  it('leads over a start, waypoints and a goal, in any order', async () => {
    const b = builder('summer');
    const [hut] = await searchGoals('Watzmannhaus');
    await b.setGoal(hut);
    const { line } = b.options[0].plan;
    const at = (share: number) => line[Math.floor((line.length - 1) * share)];
    b.start();
    await b.addPoint({ lng: at(0)[0], lat: at(0)[1], name: 'My location' });
    await b.addPoint({ lng: hut.lng, lat: hut.lat, name: hut.name });
    await b.tapMap(at(0.4)[0], at(0.4)[1]);
    const detour = b.line.length;
    await b.movePointUp(2);
    expect(b.taps.map((p) => p.name)).toEqual(['My location', expect.any(String), 'Watzmannhaus']);
    expect(b.isConnecting).toBe(false);
    expect(b.line.length, 'no way back to the waypoint any more').toBeLessThan(detour);
    await b.removePoint(1);
    expect(b.taps).toHaveLength(2);
    expect(b.build('Hut', ['hike'])!.waypoints.at(-1)!.elevation).toBeGreaterThan(1850);
  });

  it('follows the trails between quick taps, takes one back and closes a loop', async () => {
    const b = builder('summer');
    const [hut] = await searchGoals('Watzmannhaus');
    await b.setGoal(hut);
    const { line } = b.options[0].plan;
    const at = (share: number) => line[Math.floor((line.length - 1) * share)];
    b.start();
    await Promise.all([0, 0.4, 0.8].map((s) => b.tapMap(at(s)[0], at(s)[1])));
    expect(b.taps).toHaveLength(3);
    const long = b.line.length;
    expect(long).toBeGreaterThan(20);
    b.undo();
    expect(b.line.length).toBeLessThan(long);
    const closing = b.backToStart();
    expect(b.isConnecting).toBe(true);
    expect(b.build('Loop', ['hike']), 'without its last part').toBeNull();
    await closing;
    expect(b.isConnecting).toBe(false);
    const [first, last] = [b.line[0], b.line.at(-1)!];
    expect(Math.hypot(first[0] - last[0], first[1] - last[1])).toBeLessThan(0.001);
    const tour = b.build('Loop', ['hike'])!;
    expect(tour.route).toBeUndefined();
    expect(tour.way).toMatchObject({ hasFerrata: false, hasGlacier: false });
    expect(tour.way!.offTrailM).toBeLessThan(100);
  });

  it('keeps the routes on their way when a start is tapped early', async () => {
    const b = builder('summer');
    const [hut] = await searchGoals('Watzmannhaus');
    const search = b.setGoal(hut);
    const tap = b.tapMap(hut.lng + 0.01, hut.lat);
    await Promise.all([search, tap]);
    expect(b.options.length).toBeGreaterThan(1);
  });

  it('shows a goal from a pin at once and then names it', async () => {
    const b = builder('summer');
    const [hut] = await searchGoals('Watzmannhaus');
    const done = b.setGoalNear({ ...hut, name: 'Point', kind: 'point' });
    expect(b.goal?.name).toBe('Point');
    expect(b.note).not.toBe('');
    await done;
    expect(b.goal?.name).toBe('Watzmannhaus');
    expect(b.build()?.name).toBe('Watzmannhaus');
  });

  it('drops the results of a goal that is no longer wanted', async () => {
    const b = builder('summer');
    const [a, c] = [(await searchGoals('Benediktenwand'))[0], (await searchGoals('Geigelstein'))[0]];
    const first = b.setGoal(a);
    await b.setGoal(c);
    await first;
    expect(b.goal?.name).toBe('Geigelstein');
    expect(b.options[0].plan.goal.name).toBe('Geigelstein');
    b.stop();
    expect(b.build()).toBeNull();
  });
});
