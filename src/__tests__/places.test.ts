import { describe, expect, it } from 'vitest';
// @ts-expect-error A script without types
import { readHut, readPeriods, readZone, readZones, simplifyRing } from '../../scripts/places-tags.mjs';
import { isZoneActive, PlaceStore, zonePeriodText, type Zone } from '../data/places';

describe('OpenStreetMap tags of closed areas', () => {
  const area = { boundary: 'protected_area' };

  it('reads yearly periods, and none where hours or weekdays matter', () => {
    expect(readPeriods('(Dec 1 - Apr 30)')).toEqual([[1201, 430]]);
    expect(readPeriods('Nov15-Apr30')).toEqual([[1115, 430]]);
    expect(readPeriods('Dec-Mar; Jul 1-15')).toEqual([[1201, 331], [701, 715]]);
    expect(readPeriods('Feb')).toEqual([[201, 229]]);
    expect(readPeriods('dusk-dawn')).toBeNull();
    expect(readPeriods('Mo-Fr')).toBeNull();
    expect(readPeriods('Dec 1 - Apr 30 AND snow')).toBeNull();
  });

  it('tells closed areas from requests and from areas with a duty to stay on paths', () => {
    const rule = (tags: object) => {
      const zone = readZone({ ...area, ...tags });
      return zone && [zone.rule, zone.periods ?? zone.season ?? null];
    };
    expect(rule({ 'access:conditional': 'no @ (Dec 1 - May 15)' })).toEqual(['closed', [[1201, 515]]]);
    expect(rule({ 'access:conditional': 'discouraged @ (Dec 1-Apr 15)' })).toEqual(['avoid', [[1201, 415]]]);
    expect(rule({ 'access:offroad:conditional': 'no @ (Nov 1 - Jun 15)' })).toEqual(['paths', [[1101, 615]]]);
    expect(rule({ name: 'Wald-Wild-Schongebiet', seasonal: 'winter', access: 'discouraged' })).toEqual(['avoid', 'winter']);
    expect(rule({ foot: 'no' })).toEqual(['closed', null]);
    expect(rule({ 'access:offroad': 'no' })).toEqual(['paths', null]);
    // A reserve with paths, an ordinary one, and one at sea
    expect(rule({ access: 'no', foot: 'yes', name: 'Réserve naturelle' })).toBeNull();
    expect(rule({ access: 'no', name: 'Réserve naturelle nationale' })).toBeNull();
    expect(rule({ protection_title: 'Naturschutzgebiet' })).toBeNull();
    expect(rule({ name: 'Ruhezone I/18', 'seamark:type': 'restricted_area' })).toBeNull();
    expect(readZone({ building: 'yes', foot: 'no' })).toBeNull();
  });

  it('keeps every nature reserve, also when a rule holds only for a part of the year', () => {
    const rules = (tags: object) => readZones(tags).map((z: Zone) => z.rule);
    const reserve = { ...area, protection_title: 'Naturschutzgebiet', name: 'Karwendel' };
    expect(rules(reserve)).toEqual(['reserve']);
    expect(rules({ leisure: 'nature_reserve', name: 'Moos' })).toEqual(['reserve']);
    expect(rules({ boundary: 'national_park', name: 'Nationalpark Berchtesgaden' })).toEqual(['reserve']);
    expect(rules({ ...reserve, 'access:offroad:conditional': 'no @ (Nov 1 - Jun 15)' })).toEqual(['paths', 'reserve']);
    expect(rules({ ...reserve, 'access:offroad': 'no' })).toEqual(['paths']);
    // Zones for game, landscape protection, nature parks and single trees are not reserves
    expect(rules({ ...area, protect_class: '4', name: 'Wald-Wild-Schongebiet', seasonal: 'winter', access: 'discouraged' })).toEqual(['avoid']);
    expect(rules({ ...area, protect_class: '5', protection_title: 'Landschaftsschutzgebiet' })).toEqual([]);
    expect(rules({ ...area, leisure: 'nature_reserve', name: 'Naturpark Ammergauer Alpen' })).toEqual([]);
    expect(rules({ ...area, protection_title: 'Naturdenkmal', name: 'Linde' })).toEqual([]);
    expect(rules({ ...area, protect_class: '4', name: 'Naturpark Karwendel' })).toEqual(['reserve']);
    expect(rules({ ...area, protect_class: '5', protection_title: 'Ruhegebiet' })).toEqual(['reserve']);
    expect(readZones({ bafu_rule: 'R170', name: 'Kärpf' })).toMatchObject([{ name: 'Kärpf', rule: 'paths', season: 'winter' }]);
  });

  it('reads huts with their winter room and leaves out private ones', () => {
    const tags = { tourism: 'alpine_hut', name: 'Hütte', ele: '2041.6', winter_room: 'yes', 'winter_room:capacity': '8', opening_hours: 'Jun-Oct', website: 'javascript:x' };
    expect(readHut(tags)).toEqual({ name: 'Hütte', kind: 'hut', ele: 2042, winterRoom: 'yes', winterBeds: 8, hours: 'Jun-Oct' });
    expect(readHut({ ...tags, access: 'private' })).toBeNull();
    expect(readHut({ tourism: 'hotel', name: 'Hotel' })).toBeNull();
  });

  it('simplifies an outline by less than 8 m and drops one without area', () => {
    const ring = [[11, 47], [11.01, 47.00001], [11.02, 47], [11.02, 47.02], [11, 47.02], [11, 47]];
    expect(simplifyRing(ring)).toEqual([[11, 47], [11.02, 47], [11.02, 47.02], [11, 47.02], [11, 47]]);
    expect(simplifyRing([[11, 47], [11.00001, 47], [11, 47.00001], [11, 47]])).toBeNull();
  });
});

describe('Places at a pin', () => {
  const box = (w: number, s: number, e: number, n: number) => [[w, s], [e, s], [e, n], [w, n], [w, s]];
  const winter: Zone = { rule: 'avoid', periods: [[1201, 430]], polygons: [[box(11, 47, 12, 48), box(11.4, 47.4, 11.6, 47.6)]] };
  const always: Zone = { rule: 'closed', polygons: [[box(11, 47, 11.2, 47.2)]] };
  const store = new PlaceStore('/');
  store.zones = [winter, always];

  it('knows the days on which a zone holds, also over new year', () => {
    const on = (date: string) => isZoneActive(winter, date);
    expect([on('2026-12-01'), on('2027-01-15'), on('2027-04-30'), on('2027-05-01'), on('2026-11-30')]).toEqual([true, true, true, false, false]);
    expect(isZoneActive(always, '2026-07-01')).toBe(true);
    expect(isZoneActive({ ...always, season: 'winter' }, '2026-07-01')).toBe(false);
    expect([winter, always, { ...always, season: 'winter' as const }].map(zonePeriodText)).toEqual(['1 Dec to 30 Apr', 'All year', 'Winter']);
    expect(store.zoneFeatures('2026-07-01').features).toHaveLength(1);
  });

  it('finds the zones around a place, the strictest first, and leaves out holes', () => {
    expect(store.zonesAt(11.1, 47.1)).toEqual([always, winter]);
    expect(store.zonesAt(11.5, 47.5)).toEqual([]);
    expect(store.zonesAt(11.5, 47.3)).toEqual([winter]);
  });

  it('finds the nearest hut within reach', () => {
    store.huts = [
      { lng: 11.5, lat: 47.5, name: 'Near', kind: 'hut' },
      { lng: 11.501, lat: 47.5, name: 'Far', kind: 'hut' },
    ];
    expect(store.hutNear(11.5002, 47.5, 30)?.name).toBe('Near');
    expect(store.hutNear(11.52, 47.5, 150)).toBeNull();
  });
});
