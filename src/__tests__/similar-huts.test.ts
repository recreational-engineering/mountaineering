// @ts-expect-error the app itself has no Node types
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkTour } from '../tour/tour-code';
import { hutViewAt, similarHuts, tourOfHut, type HutView } from '../tour/similar-huts';

const huts = JSON.parse(readFileSync('public/places/hut-views.json', 'utf8')) as HutView[];

function hut(name: string): HutView {
  const found = huts.find((h) => h.name === name);
  if (!found) throw new Error(`${name} is not rated`);
  return found;
}
const namesLike = (name: string, listed: HutView[] = []) =>
  similarHuts(huts, hut(name), listed)!.map((s) => s.hut.name);

describe('ratings of the huts', () => {
  it('see farther from a summit than from a basin', () => {
    for (const summit of ['Rifugio Capanna Piz Fassa', 'Rifugio Nuvolau', 'Seethalerhütte', 'Franz-Eduard-Matras-Haus']) {
      expect(hut(summit).view, summit).toBeGreaterThan(90);
      expect(hut(summit).free, summit).toBeGreaterThan(85);
    }
    for (const basin of ['Höllentalangerhütte', 'Berliner Hütte', 'Winnebachseehütte']) {
      expect(hut(basin).view, basin).toBeLessThan(50);
      expect(hut(basin).free, basin).toBeLessThan(50);
    }
  });

  it('know the lake and the way up', () => {
    expect(hut('Zittauer Hütte').lakeM).toBeLessThan(200);
    expect(hut('Friesenberghaus').lake).toBe('Friesenbergsee');
    expect(hut('Seethalerhütte').lake).toBeUndefined();
    expect(Math.abs(hut('Olpererhütte').climbM! - 605)).toBeLessThan(60);
    expect(Math.abs(hut('Zittauer Hütte').climbM! - 900)).toBeLessThan(60);
  });
});

describe('similar huts', () => {
  it('has a lake when the chosen hut has one, and a view when that is what it offers', () => {
    const atLake = similarHuts(huts, hut('Friesenberghaus'), [])!;
    expect(atLake.filter((s) => s.hut.lake).length).toBeGreaterThanOrEqual(8);
    const withView = similarHuts(huts, hut('Rifugio Capanna Piz Fassa'), [])!;
    expect(withView.every((s) => s.hut.view > 85)).toBe(true);
  });

  it('leaves out the chosen hut, the huts of the list and huts at lifts', () => {
    const first = namesLike('Olpererhütte');
    expect(first).toHaveLength(10);
    expect(first).not.toContain('Olpererhütte');
    const listed = first.slice(0, 3).map(hut);
    // The list may hold a hut a few steps beside its place in the ratings
    const beside = listed.map((h) => ({ ...h, lat: h.lat + 0.001 }));
    const next = namesLike('Olpererhütte', beside);
    for (const { name } of listed) expect(next).not.toContain(name);
    expect(similarHuts(huts, hut('Olpererhütte'), [])!.some((s) => s.hut.atLift)).toBe(false);
  });

  it('comes best first', () => {
    const matches = similarHuts(huts, hut('Olpererhütte'), [])!.map((s) => s.match);
    expect(matches).toEqual([...matches].sort((a, b) => b - a));
  });

  it('prefers the shorter drive among like huts but keeps far ones that fit better', () => {
    const [a, b] = similarHuts(huts, hut('Olpererhütte'), [])!.map((s) => s.hut);
    const pair = [hut('Olpererhütte'), a, { ...a, name: 'Twin', lat: a.lat + 0.1, start: b.start }];
    const driveMinutes = (lng: number) => (lng === a.start![0] ? 480 : 120);
    expect(similarHuts(pair, hut('Olpererhütte'), [], { driveMinutes })!.map((s) => s.hut.name)).toEqual(['Twin', a.name]);
    const worse = { ...pair[2], view: 0, free: 0 };
    expect(similarHuts([pair[0], a, worse], hut('Olpererhütte'), [], { driveMinutes })![0].hut.name).toBe(a.name);
  });

  it('says when a place has no rated hut', () => {
    expect(hutViewAt(huts, { lng: 11.57, lat: 48.14 })).toBeNull();
    expect(similarHuts(huts, { lng: 11.57, lat: 48.14 }, [])).toBeNull();
  });
});

describe('a suggestion in the list', () => {
  it('can be saved, with the facts of the hut and open ratings', () => {
    const tour = tourOfHut(hut('Zittauer Hütte'), null, 141, () => false);
    expect(tour).toMatchObject({ id: 'zittauer-huette', attributes: ['hike', 'hut', 'lake'] });
    expect(tour.hut).toMatchObject({ food: null, pano: null, perks: ['Lake'], driveH: 2.4, climbM: hut('Zittauer Hütte').climbM });
  });

  it('never takes the id of another tour', () => {
    const taken = new Set(['zittauer-huette', 'zittauer-huette-2']);
    expect(tourOfHut(hut('Zittauer Hütte'), null, null, (id) => taken.has(id)).id).toBe('zittauer-huette-3');
  });

  it('is valid for every rated hut', () => {
    const invalid = huts.filter((h) => {
      try {
        checkTour(tourOfHut(h, null, 200, () => false));
        return false;
      } catch {
        return true;
      }
    });
    expect(invalid.map((h) => h.name)).toEqual([]);
  });
});
