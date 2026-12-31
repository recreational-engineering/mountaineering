import { afterEach, describe, expect, it } from 'vitest';
import { RouteNavigator } from '../tour/navigation';
import { DEFAULT_PACE, legMinutes, setPace } from '../tour/planner';

const M_LAT = 111_195;
/** Straight north, 100 m between points, 10 m of climb each. */
const LINE = Array.from({ length: 51 }, (_, i) => ({ lng: 11, lat: 47 + (i * 100) / M_LAT, elevation: 1000 + i * 10 }));
const at = (meters: number, offM = 0, accuracyM = 10) => ({
  lng: 11 + offM / (M_LAT * Math.cos((47 * Math.PI) / 180)),
  lat: 47 + meters / M_LAT,
  accuracyM,
});

describe('Own place on a tour', () => {
  afterEach(() => setPace(DEFAULT_PACE));

  it('says what is left to the goal, then what is left of the way back', () => {
    const nav = new RouteNavigator(LINE, true, false);
    expect(nav.status()).toBeNull();
    const there = nav.update(at(2000, 20));
    expect(there).toMatchObject({ isWayBack: false, offRouteM: null });
    expect(there.doneM).toBeCloseTo(2000, -1);
    expect(there.totalM).toBeCloseTo(5000, -1);
    expect(there.climbedM).toBeCloseTo(200, 0);
    expect(there.climbM).toBe(500);

    nav.update(at(5000));
    const back = nav.update(at(4000));
    expect(back.isWayBack).toBe(true);
    expect(back.doneM).toBeCloseTo(1000, -1);
    expect(back.lineM).toBeCloseTo(4000, -1);
    expect(back.descentM).toBe(500);
    expect(back.descendedM).toBeCloseTo(100, 0);
    expect(nav.update(at(0)).leftMin).toBeCloseTo(0, 0);
  });

  it('stays on the way there when the position jumps back a little', () => {
    const nav = new RouteNavigator(LINE, true, false);
    nav.update(at(3000));
    const s = nav.update(at(2900));
    expect(s.isWayBack).toBe(false);
    expect(s.doneM).toBeCloseTo(2900, -1);
  });

  it('turns by hand before the goal, and goes on where it was after a restart', () => {
    const nav = new RouteNavigator(LINE, true, false);
    nav.update(at(3000));
    nav.setWayBack(true);
    expect(nav.status()).toMatchObject({ isWayBack: true });
    expect(nav.update(at(2500)).doneM).toBeCloseTo(2500, -1);
    const again = new RouteNavigator(LINE, true, false, nav.furthestM);
    expect(again.update(at(2400)).isWayBack).toBe(true);
    again.setWayBack(false);
    expect(again.status()).toMatchObject({ isWayBack: false });
  });

  it('says how far off the route a place is, and does not count it as progress', () => {
    const nav = new RouteNavigator(LINE, true, false);
    nav.update(at(1000));
    expect(nav.update(at(4000, 300)).offRouteM).toBeCloseTo(300, -1);
    expect(nav.furthestM).toBeCloseTo(1000, -1);
    nav.update(at(4500, 0, 500));
    expect(nav.furthestM, 'an inexact position').toBeCloseTo(1000, -1);
  });

  it('starts a loop at its start, not at its end in the same place', () => {
    const side = (n: number, f: (i: number) => [number, number]) => Array.from({ length: n }, (_, i) => f(i));
    const loop = [
      ...side(20, (i) => [0, i * 100]),
      ...side(20, (i) => [i * 100, 2000]),
      ...side(20, (i) => [2000, 2000 - i * 100]),
      ...side(21, (i) => [2000 - i * 100, 0]),
    ].map(([x, y]) => ({ lng: at(0, x).lng, lat: at(y).lat, elevation: 1000 }));
    const nav = new RouteNavigator(loop, false, false);
    expect(nav.update(at(0)).doneM).toBeCloseTo(0, -1);
    for (const p of loop) nav.update({ ...p, accuracyM: 5 });
    const end = nav.status()!;
    expect(end.totalM - end.doneM).toBeCloseTo(0, -1);
  });

  describe('time left at the real pace', () => {
    /** Walks from one place to another, with a position each minute. Returns the end time. */
    const walk = (nav: RouteNavigator, fromM: number, toM: number, minutes: number, startMin = 0) => {
      for (let i = 0; i <= minutes; i++) nav.update(at(fromM + ((toM - fromM) * i) / minutes), (startMin + i) * 60_000);
      return startMin + minutes;
    };
    const planned = (meters: number) => new RouteNavigator(LINE, true, false).update(at(meters), 0).leftMin;
    /** By the plan, for each km of the way there: 15 min for the distance and half of 15 min for the climb. */
    const KM_MIN = 22.5;

    it('keeps to the plan when walked as planned', () => {
      const nav = new RouteNavigator(LINE, true, false);
      walk(nav, 0, 3000, 3 * KM_MIN);
      expect(nav.status()!.leftMin / planned(3000)).toBeCloseTo(1, 1);
    });

    it('grows when slower and shrinks when faster', () => {
      const slow = new RouteNavigator(LINE, true, false);
      walk(slow, 0, 3000, 3 * KM_MIN * 1.5);
      // 67.5 min took 101, and the plan counts like 30 min more
      expect(slow.status()!.leftMin / planned(3000)).toBeCloseTo(1.35, 1);
      const fast = new RouteNavigator(LINE, true, false);
      walk(fast, 0, 3000, 3 * KM_MIN * 0.6);
      expect(fast.status()!.leftMin / planned(3000)).toBeCloseTo(0.72, 1);
    });

    it('does not take a long rest or a lift for the pace', () => {
      const nav = new RouteNavigator(LINE, true, false);
      const rest = walk(nav, 0, 2000, 2 * KM_MIN);
      const on = walk(nav, 2000, 2000, 90, rest);
      walk(nav, 2000, 3000, KM_MIN, on);
      expect(nav.status()!.leftMin / planned(3000)).toBeCloseTo(1, 1);
      const lift = new RouteNavigator(LINE, true, false);
      walk(lift, 0, 4000, 6);
      expect(lift.status()!.leftMin / planned(4000)).toBeCloseTo(1, 1);
    });

    it('goes on after the app was closed, also with positions far apart', () => {
      const nav = new RouteNavigator(LINE, true, false);
      nav.update(at(0), 0);
      const { furthestM, walk: log } = JSON.parse(JSON.stringify(nav)) as RouteNavigator;
      const again = new RouteNavigator(LINE, true, false, furthestM, log);
      expect(again.update(at(3000), 3 * KM_MIN * 1.5 * 60_000).leftMin / planned(3000)).toBeCloseTo(1.35, 1);
    });

    it('follows new speeds in the settings', () => {
      const nav = new RouteNavigator(LINE, true, false);
      walk(nav, 0, 3000, 3 * KM_MIN * 0.5);
      const before = nav.status()!.leftMin;
      setPace({ ...DEFAULT_PACE, hikeUp: 800, flat: 8000 });
      nav.updateTimes();
      // The own pace is the same, only less has to be made up for
      expect(nav.status()!.leftMin).toBeLessThan(before);
      expect(nav.status()!.leftMin / planned(3000)).toBeCloseTo(1, 1);
    });
  });

  it('estimates less time with a faster pace', () => {
    const before = legMinutes(1000, 400, false);
    const slow = new RouteNavigator(LINE, true, false).update(at(0)).leftMin;
    setPace({ ...DEFAULT_PACE, hikeUp: 800, flat: 8000 });
    expect(legMinutes(1000, 400, false)).toBeCloseTo(before / 2, 5);
    expect(new RouteNavigator(LINE, true, false).update(at(0)).leftMin).toBeLessThan(slow * 0.6);
  });
});
