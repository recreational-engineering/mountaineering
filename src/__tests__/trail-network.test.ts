// @ts-expect-error the app itself has no Node types
import { existsSync, readFileSync, statSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { haversineMeters } from '../data/dem';
import { loadGoals, searchGoals } from '../data/goal-search';
import tileIndex from '../data/trail-tiles-index.json';
import { climbOf, TrailNetwork, trailTileUrls } from '../tour/trail-network';
import type { RoutePlan, SeasonMode, TourGoal } from '../types';

const MUNICH = { lng: 11.57, lat: 48.14 };

function readFile(path: string): ArrayBuffer | null {
  if (!existsSync(path)) return null;
  return new Uint8Array(readFileSync(path)).buffer;
}

let loaded: string[] = [];
const loadTile = async (x: number, y: number) => {
  loaded.push(`${x}/${y}`);
  return readFile(`public/trails/${x}/${y}.bin`);
};
const network = new TrailNetwork(loadTile);

async function goalNamed(name: string): Promise<TourGoal> {
  const goal = (await searchGoals(name, MUNICH)).find((g) => g.name === name);
  if (!goal) throw new Error(`${name} is not in the list`);
  return goal;
}

const routes = async (name: string, season: SeasonMode) => network.routesTo(await goalNamed(name), { season });

function largestGap(line: RoutePlan['line']): number {
  let gap = 0;
  for (let i = 1; i < line.length; i++) {
    gap = Math.max(gap, haversineMeters(line[i - 1][1], line[i - 1][0], line[i][1], line[i][0]));
  }
  return gap;
}

/** Starts within 400 m of a place, given as [lat, lng]. */
const startsAt = (plans: RoutePlan[], [lat, lng]: [number, number]) =>
  plans.filter((p) => haversineMeters(p.start.lat, p.start.lng, lat, lng) < 400);

beforeAll(async () => {
  await loadGoals(async () => readFile('public/trails/goals.bin')!);
});

describe('routes to a goal', () => {
  /** Climb from the start as in published tour descriptions. */
  const known: Array<[string, SeasonMode, [number, number], number]> = [
    ['Hochiss', 'summer', [47.4251, 11.7522], 1310],
    ['Olpererhütte', 'summer', [47.0391, 11.7023], 620],
    ['Lamsenjochhütte', 'summer', [47.4029, 11.6171], 693],
    ['Benediktenwand', 'summer', [47.6174, 11.499], 1100],
    ['Watzmannhaus', 'summer', [47.6037, 12.9491], 1137],
    ['Heimgarten', 'summer', [47.6295, 11.2405], 1070],
    ['Geigelstein', 'summer', [47.7075, 12.283], 1115],
    ['Habicht', 'summer', [47.028, 11.3306], 2008],
    ['Lampsenspitze', 'winter', [47.1485, 11.1333], 1194],
    ['Zischgeles', 'winter', [47.1485, 11.1333], 1315],
    ['Pirchkogel', 'winter', [47.2132, 11.0226], 820],
  ];

  it.each(known)('climbs to %s in %s as far as guidebooks say', async (name, season, start, climb) => {
    const plans = await routes(name, season);
    const [plan] = startsAt(plans, start);
    expect(plan, plans.map((p) => p.start.name).join(', ')).toBeDefined();
    expect(plan.ascentM).toBeGreaterThan(climb * 0.88);
    expect(plan.ascentM).toBeLessThan(climb * 1.12);
  });

  it.each(known.map(([name, season]) => [name, season] as const))('draws complete ways to %s in %s', async (name, season) => {
    const goal = await goalNamed(name);
    for (const plan of await network.routesTo(goal, { season })) {
      const [first, last] = [plan.line[0], plan.line[plan.line.length - 1]];
      expect(largestGap(plan.line)).toBeLessThan(150);
      expect(haversineMeters(first[1], first[0], plan.start.lat, plan.start.lng)).toBeLessThan(5);
      expect(haversineMeters(last[1], last[0], goal.lat, goal.lng)).toBeLessThan(40);
      expect(plan.start.name).not.toBe('');
      expect(plan.offTrailM).toBeLessThan(150);
      const drawn = plan.line.slice(1).reduce((sum, p, i) => sum + haversineMeters(plan.line[i][1], plan.line[i][0], p[1], p[0]), 0);
      expect(plan.distanceM / drawn).toBeGreaterThan(0.95);
      expect(plan.distanceM / drawn).toBeLessThan(1.1);
    }
  });

  it('offers starts in different places', async () => {
    const plans = await routes('Lamsenjochhütte', 'summer');
    // From the Achensee side, from the Eng, and from the Inn valley
    expect(startsAt(plans, [47.4029, 11.6171])).toHaveLength(1);
    expect(startsAt(plans, [47.4037, 11.567])).toHaveLength(1);
    expect(plans.length).toBeGreaterThanOrEqual(3);
    expect(plans.length).toBeLessThanOrEqual(4);
  });

  it('prefers a start with a shorter drive', async () => {
    const goal = await goalNamed('Lamsenjochhütte');
    const byWalk = await network.routesTo(goal, { season: 'summer' });
    const eng = (p: RoutePlan) => startsAt([p], [47.4037, 11.567]).length === 1;
    expect(eng(byWalk[0])).toBe(false);
    const byDrive = await network.routesTo(goal, {
      season: 'summer',
      driveMinutes: (lng) => (lng < 11.59 ? 60 : 240),
    });
    expect(eng(byDrive[0])).toBe(true);
  });

  it('uses ski tour lines in winter and no via ferrata', async () => {
    const plans = await routes('Lampsenspitze', 'winter');
    expect(plans[0].skiShare).toBeGreaterThan(0.95);
    for (const p of [...plans, ...(await routes('Zugspitze', 'winter'))]) expect(p.hasFerrata).toBe(false);
  });

  it('finds goals whose routes cross tile borders', async () => {
    loaded = [];
    const plans = await new TrailNetwork(loadTile).routesTo(await goalNamed('Birkkarspitze'), { season: 'summer' });
    expect(new Set(loaded).size).toBeGreaterThan(2);
    expect(plans[0].distanceM).toBeGreaterThan(12000);
    expect(largestGap(plans[0].line)).toBeLessThan(150);
  });

  it('marks climbing routes and glaciers', async () => {
    const [triglav] = await routes('Triglav', 'summer');
    expect(triglav.hasFerrata).toBe(true);
    const wildspitze = await routes('Wildspitze', 'summer');
    expect(wildspitze.every((p) => p.hasGlacier)).toBe(true);
    const [heimgarten] = await routes('Heimgarten', 'summer');
    expect(heimgarten).toMatchObject({ hasFerrata: false, hasGlacier: false, sacGrade: 2 });
  });

  it('starts from a given place', async () => {
    const goal = await goalNamed('Lamsenjochhütte');
    const plan = await network.routeFrom({ lng: 11.567, lat: 47.4037 }, goal, { season: 'summer' });
    expect(plan!.start.name).toBe('Eng');
    expect(plan!.distanceM).toBeGreaterThan(5000);
    expect(plan!.distanceM).toBeLessThan(6000);
  });
});

describe('a way between two taps', () => {
  const hochiss = { lng: 11.76481, lat: 47.45845 };
  const rofanspitze = { lng: 11.7932, lat: 47.4576 };

  it('follows the trails', async () => {
    const way = await network.connect(hochiss, rofanspitze, { season: 'summer' });
    expect(way.onTrail).toBe(true);
    expect(way.hasFerrata).toBe(false);
    expect(way.distanceM).toBeGreaterThan(2200);
    expect(way.distanceM).toBeLessThan(6000);
    expect(largestGap(way.line)).toBeLessThan(150);
  });

  it('is the same way back, with climb and descent swapped', async () => {
    const there = await network.connect(hochiss, rofanspitze, { season: 'summer' });
    const back = await network.connect(rofanspitze, hochiss, { season: 'summer' });
    expect(there.line[0]).toEqual(back.line[back.line.length - 1]);
    expect(Math.abs(there.ascentM - back.descentM)).toBeLessThan(60);
  });

  it('is a straight line where there is no trail', async () => {
    const way = await network.connect({ lng: 11.7, lat: 47.45 }, { lng: 11.705, lat: 47.46 }, { season: 'summer' });
    expect(way.onTrail).toBe(false);
    expect(way.line).toHaveLength(2);
    expect(way.offTrailM).toBeCloseTo(way.distanceM);
  });

  it('stays in place for the same tap twice', async () => {
    const way = await network.connect(hochiss, hochiss, { season: 'summer' });
    expect(way.distanceM).toBe(0);
    expect(way.line).toHaveLength(2);
  });
});

describe('goals', () => {
  it('finds the goal next to a tap', async () => {
    expect((await network.goalNear(11.765, 47.4584))?.name).toBe('Hochiss');
    expect(await network.goalNear(11.7, 47.45, 100)).toBeNull();
  });

  it.each([
    ['hochis', 'Hochiss'],
    ['olperer hutte', 'Olpererhütte'],
    ['Olpererhuette', 'Olpererhütte'],
    ['zugspize', 'Zugspitze'],
    ['grossglockner', 'Großglockner'],
    ['schneibstein', 'Schneibstein'],
    ['cervino', 'Matterhorn'],
    ['lamsenjochh', 'Lamsenjochhütte'],
  ])('finds "%s"', async (query, name) => {
    const [hit] = await searchGoals(query, MUNICH);
    expect(hit.name).toBe(name);
    expect(hit.subtitle).not.toBe('');
  });

  it('puts the nearer one of like names first', async () => {
    const [bavaria] = await searchGoals('Rotwand', MUNICH);
    const [dolomites] = await searchGoals('Rotwand', { lng: 11.6, lat: 46.4 });
    expect(bavaria.elevationM).toBe(1884);
    expect(dolomites.elevationM).toBe(2806);
  });

  it('gives at most eight hits, and none for nonsense', async () => {
    expect(await searchGoals('berg')).toHaveLength(8);
    expect(await searchGoals('qwxz')).toHaveLength(0);
    expect(await searchGoals('h')).toHaveLength(0);
  });
});

describe('files', () => {
  it('lists the tiles of an area for offline use', () => {
    const urls = trailTileUrls([11.6, 47.35, 11.8, 47.5]);
    expect(urls.at(-1)).toMatch(/trails\/goals\.bin$/);
    expect(urls.length).toBeGreaterThan(3);
    for (const url of urls) expect(existsSync(`public${url}`)).toBe(true);
  });

  it('stays small enough to host', () => {
    let total = 0;
    for (const [x, ys] of Object.entries(tileIndex)) {
      for (const y of ys) total += statSync(`public/trails/${x}/${y}.bin`).size;
    }
    expect(total).toBeLessThan(45e6);
    expect(statSync('public/trails/goals.bin').size).toBeLessThan(9e5);
  });

  it('does not climb the noise of the height data', () => {
    const at = (ele: number): [number, number, number] => [11, 47, ele];
    expect(climbOf([1000, 1004, 999, 1005, 1100, 1096, 1200].map(at))).toEqual({ ascentM: 201, descentM: 0 });
    expect(climbOf([1000, 1100, 1050, 1200].map(at))).toEqual({ ascentM: 250, descentM: 50 });
  });
});
