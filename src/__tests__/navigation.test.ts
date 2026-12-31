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

  it('estimates less time with a faster pace', () => {
    const before = legMinutes(1000, 400, false);
    const slow = new RouteNavigator(LINE, true, false).update(at(0)).leftMin;
    setPace({ ...DEFAULT_PACE, hikeUp: 800, flat: 8000 });
    expect(legMinutes(1000, 400, false)).toBeCloseTo(before / 2, 5);
    expect(new RouteNavigator(LINE, true, false).update(at(0)).leftMin).toBeLessThan(slow * 0.6);
  });
});
