import { describe, expect, it } from 'vitest';
import { costBenefit, type HutFacts } from '../tour/catalog';
import {
  DEFAULT_TOUR_LIST_STATE,
  NO_LIMITS,
  activeFilterCount,
  effectiveSort,
  startsDescending,
  visibleTours,
  type TourListItem,
  type TourListState,
} from '../tour/tour-list';
import type { TourAttribute } from '../types';
import { cardMarkup, compareMarkup, detailMarkup, photoUrl, terrainSvg } from '../ui/tour-list-panel';

const HUT: HutFacts = { food: 2, pano: 2, perks: [], altitudeM: 2500, climbM: 1000, distanceKm: 5, driveH: 2 };

function item(id: string, change: Partial<TourListItem> = {}, hut?: Partial<HutFacts>, attributes: TourAttribute[] = ['hut']): TourListItem {
  return {
    tour: { id, name: id, attributes, goal: { lng: 11, lat: 47, elevationM: 2500 }, ...(hut && { hut: { ...HUT, ...hut } }) },
    weather: 50,
    weatherReason: '',
    isRating: false,
    driveMinutes: 120,
    climbM: 1000,
    distanceKm: 5,
    durationMin: null,
    isPending: false,
    ...change,
  };
}
const state = (change: Partial<TourListState> = {}): TourListState => ({ ...DEFAULT_TOUR_LIST_STATE, ...change });
const ids = (items: TourListItem[], change: Partial<TourListState> = {}) => visibleTours(items, state(change)).map((i) => i.tour.id);

describe('filtering the tour list', () => {
  const items = [
    item('both', {}, undefined, ['hut', 'lake']),
    item('hut', {}, undefined, ['hut']),
    item('lake', {}, undefined, ['lake', 'hike']),
  ];

  it('shows everything without a chip, and only what has all chosen ones', () => {
    expect(ids(items)).toEqual(['both', 'hut', 'lake']);
    expect(ids(items, { attributes: new Set(['lake']) })).toEqual(['both', 'lake']);
    expect(ids(items, { attributes: new Set(['lake', 'hut']) })).toEqual(['both']);
  });

  it('keeps the limits, including their own value, and leaves out what is not known', () => {
    const tours = [item('a', { climbM: 900, driveMinutes: 60 }), item('b', { climbM: 901, driveMinutes: 61 }), item('c', { climbM: null, driveMinutes: null })];
    expect(ids(tours, { limits: { ...NO_LIMITS, climb: { min: null, max: 900 } } })).toEqual(['a']);
    expect(ids(tours, { limits: { ...NO_LIMITS, drive: { min: null, max: 60 } } })).toEqual(['a']);
    expect(ids(tours, { limits: { ...NO_LIMITS, climb: { min: 901, max: null } } })).toEqual(['b']);
    expect(ids(tours, { limits: { ...NO_LIMITS, climb: { min: 900, max: 901 } } })).toEqual(['a', 'b']);
    expect(ids(tours, { limits: { ...NO_LIMITS, climb: { min: 0, max: null } } })).toEqual(['a', 'b']);
  });

  it('filters by Cost Benefit', () => {
    const tours = [item('good', {}, { climbM: 200 }), item('bad', {}, { climbM: 2000 }), item('unknown', {}, { food: null }), item('tour')];
    const good = costBenefit({ ...HUT, climbM: 200 })!.score;
    expect(ids(tours, { limits: { ...NO_LIMITS, benefit: { min: good, max: null } } })).toEqual(['good']);
    expect(ids(tours)).toHaveLength(4);
  });

  it('counts the active limits', () => {
    expect(activeFilterCount(state({ attributes: new Set(['hut']) }))).toBe(0);
    expect(activeFilterCount(state({ limits: { ...NO_LIMITS, climb: { min: 500, max: 900 }, benefit: { min: 5, max: null } } }))).toBe(2);
  });
});

describe('sorting the tour list', () => {
  it('puts the best first by itself, turns around on request, and keeps missing values last', () => {
    const items = [
      item('none', { weather: null, climbM: null, driveMinutes: null }, { pano: null }),
      item('low', { weather: 0, climbM: 200, driveMinutes: 30 }, { pano: 1 }),
      item('high', { weather: 90, climbM: 1500, driveMinutes: 200 }, { pano: 3 }),
    ];
    for (const sort of ['weather', 'benefit', 'climb', 'drive'] as const) {
      expect(startsDescending(sort)).toBe(sort === 'weather' || sort === 'benefit');
      expect(ids(items, { sort, isDescending: true })).toEqual(['high', 'low', 'none']);
      expect(ids(items, { sort, isDescending: false })).toEqual(['low', 'high', 'none']);
    }
  });

  it('sorts equal and unknown values by name and leaves the given list alone', () => {
    const items = [item('b', { weather: null }), item('a', { weather: null })];
    expect(ids(items)).toEqual(['a', 'b']);
    expect(items[0].tour.id).toBe('b');
  });

  it('falls back to Cost Benefit while the weather is off', () => {
    const items = [item('sunny', { weather: 90 }, { pano: 1 }), item('worth it', { weather: 10 }, { pano: 3 })];
    expect(ids(items)).toEqual(['sunny', 'worth it']);
    expect(ids(items, { withWeather: false })).toEqual(['worth it', 'sunny']);
    expect(ids(items, { withWeather: false, isDescending: false })).toEqual(['worth it', 'sunny']);
    expect(effectiveSort(state({ withWeather: false }))).toBe('benefit');
    expect(effectiveSort(state({ withWeather: false, sort: 'climb' }))).toBe('climb');
  });
});

describe('tour list markup', () => {
  const evil = '<img src=x onerror="alert(1)">\'';

  it('escapes every text of a tour', () => {
    const bad = item(evil, { weatherReason: evil, isPending: true }, { perks: [evil], photo: `https://x.test/"><script>`, photoCredit: evil, website: 'javascript:alert(1)' });
    const all = [
      ...Object.values(cardMarkup(bad, true)),
      ...Object.values(detailMarkup(bad, true, evil)),
      compareMarkup([bad, bad], true),
    ].join('');
    expect(all).toContain('&lt;img src=x');
    expect(all).not.toContain('<img src=x');
    expect(all).not.toContain('<script');
    expect(all).not.toContain('javascript:');
  });

  it('leaves the weather out when it is off', () => {
    const tour = item('a', { weatherReason: 'Dry' }, {});
    expect(cardMarkup(tour, true).body).toContain('Weather');
    for (const html of [cardMarkup(tour, false).body, detailMarkup(tour, false, '').scores, compareMarkup([tour, tour], false)]) {
      expect(html).not.toMatch(/Weather|Dry/);
    }
  });

  it('shows a dash for what a hut lacks and nothing for what another tour lacks', () => {
    expect(cardMarkup(item('hut', { driveMinutes: null }, { food: null }), false).body.match(/–/g)).toHaveLength(2);
    const plain = cardMarkup(item('tour', { driveMinutes: null, distanceKm: null }), false).body;
    expect(plain).not.toMatch(/–|Drive|Cost Benefit/);
    expect(plain).toContain('1000 m');
  });

  it('names the photographer only where known', () => {
    expect(detailMarkup(item('a', {}, { photo: 'a.jpg', photoCredit: 'Max' }), true, '').more).toContain('Photo: Max');
    expect(detailMarkup(item('a', {}, { photo: 'a.jpg' }), true, '').more).toBe('');
  });

  it('finds photos in the app and on the web, and draws one otherwise', () => {
    expect(photoUrl('a b.jpg')).toBe('/huts/a%20b.jpg');
    expect(photoUrl('https://x.test/a.jpg')).toBe('https://x.test/a.jpg');
    expect(photoUrl(undefined)).toBeNull();
    expect(cardMarkup(item('a'), true).media).toContain('tl-terrain');
    expect(terrainSvg('a')).toBe(terrainSvg('a'));
    expect(terrainSvg('a')).not.toBe(terrainSvg('b'));
    expect(terrainSvg('a')).not.toContain('NaN');
  });

  it('marks the best value, and none when all are equal', () => {
    const marks = (html: string) => html.match(/aria-label="Best"/g)?.length ?? 0;
    const a = item('a', { weather: 90, climbM: 500 });
    const b = item('b', { weather: 50, climbM: 1000 });
    expect(marks(compareMarkup([a, b], true))).toBe(2);
    expect(marks(compareMarkup([a, a], true))).toBe(0);
  });
});
