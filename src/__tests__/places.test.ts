// @ts-expect-error the app itself has no Node types
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error A script without types
import { markInside, matchOfficial, mergeHuts, readHut, readPeriods, readZone, readZones, simplifyRing } from '../../scripts/places-tags.mjs';
import { ALPS_POIS } from '../data/alps-poi';
import { type Hut, isZoneActive, PlaceStore, zonePeriodText, type Zone } from '../data/places';
import { GOAL_KINDS, PackedReader } from '../tour/trail-network';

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
    expect(rules({ leisure: 'nature_reserve', name: 'Wildpark Ebersberg' })).toEqual([]);
    expect(rules({ ...area, protect_class: '7', name: 'Biotop 39' })).toEqual([]);
    expect(rules({ ...area, name: 'Biotop Prantnermoos' })).toEqual(['reserve']);
    expect(rules({ ...area, protection_title: 'Naturdenkmal', name: 'Linde' })).toEqual([]);
    expect(rules({ ...area, protect_class: '4', name: 'Naturpark Karwendel' })).toEqual(['reserve']);
    expect(rules({ ...area, protect_class: '5', protection_title: 'Ruhegebiet' })).toEqual(['reserve']);
    expect(rules({ ...area, name: 'Réserve de biosphère de Camargue (zone centrale)' })).toEqual(['reserve']);
    expect(rules({ ...area, name: 'Zone tampon de la réserve de biosphère de Camargue' })).toEqual([]);
    expect(readZones({ bafu_rule: 'R170', name: 'Kärpf' })).toMatchObject([{ name: 'Kärpf', rule: 'paths', season: 'winter' }]);
  });

  it('takes the outline of an official reserve once, by its number or by name and place', () => {
    const square = (lng: number, size = 0.1) => ({ type: 'Polygon', coordinates: [[[lng, 48], [lng + size, 48], [lng + size, 48 + size], [lng, 48 + size], [lng, 48]]] });
    const multi = (lng: number) => ({ type: 'MultiPolygon', coordinates: [square(lng).coordinates] });
    const official = [
      { tags: { lfu_id: 'NSG-1', name: 'Filz' }, geometry: multi(11) },
      { tags: { lfu_id: 'NSG-2', name: 'Rohrmoos' }, geometry: multi(12) },
    ];
    const tags = { ...area, protection_title: 'Naturschutzgebiet' };
    expect(matchOfficial(official, { ...tags, 'ref:DE-BY': 'NSG-2' }, square(12))).toBe(official[1]);
    expect(matchOfficial(official, { ...tags, name: 'Naturschutzgebiet Filz' }, square(11))).toBe(official[0]);
    expect(matchOfficial(official, { ...tags, name: 'Filz' }, square(13))).toBeUndefined();
    expect(matchOfficial(official, { ...area, protect_class: '5', name: 'Filz' }, square(11))).toBeUndefined();
    // It goes on across the border, as another reserve
    expect(matchOfficial(official, { ...tags, name: 'Naturschutzgebiet Filz' }, square(11.09, 0.2))).toBeUndefined();
  });

  it('marks restricted areas within others, but no closed ones and none within a seasonal one', () => {
    const box = (lng: number, size: number) => [[[[lng, 48], [lng + size, 48], [lng + size, 48 + size], [lng, 48 + size], [lng, 48]]]];
    const zones: Zone[] = [
      { rule: 'paths', polygons: box(11.1, 0.1) },
      { rule: 'reserve', polygons: box(11, 0.4) },
      { rule: 'closed', polygons: box(11.1, 0.1) },
      { rule: 'avoid', periods: [[1201, 430]], polygons: box(12, 0.4) },
      { rule: 'reserve', polygons: box(12.1, 0.1) },
      { rule: 'reserve', polygons: box(11.3, 0.3) },
    ];
    markInside(zones);
    expect(zones.map((z) => z.inside ?? false)).toEqual([true, false, false, false, false, false]);
  });

  it('reads huts with their winter room and leaves out private ones', () => {
    const tags = { tourism: 'alpine_hut', name: 'Hütte', ele: '2041.6', winter_room: 'yes', 'winter_room:capacity': '8', opening_hours: 'Jun-Oct', website: 'javascript:x' };
    expect(readHut(tags)).toEqual({ name: 'Hütte', kind: 'hut', ele: 2042, winterRoom: 'yes', winterBeds: 8, hours: 'Jun-Oct' });
    expect(readHut({ ...tags, access: 'private' })).toBeNull();
    expect(readHut({ tourism: 'hotel', name: 'Hotel' })).toBeNull();
  });

  it('reads bivouacs that only carry a type of shelter', () => {
    const tags = { amenity: 'shelter', shelter_type: 'basic_hut', name: 'Bivacco' };
    expect(readHut(tags)).toEqual({ name: 'Bivacco', kind: 'shelter' });
    expect(readHut({ ...tags, tourism: 'museum' })).toBeNull();
    expect(readHut({ ...tags, shelter_type: 'picnic_shelter' })).toBeNull();
  });

  it('merges a hut that is mapped twice, and its winter room', () => {
    const at = { lng: 11, lat: 47, kind: 'hut' };
    const room = { ...at, lat: 47.0005, name: 'Hütte Winterraum', kind: 'shelter', beds: 8 };
    const far = { ...at, lat: 47.1, name: 'Hütte' };
    expect(mergeHuts([{ ...at, name: 'Hütte' }, { ...at, lng: 11.0003, name: 'Hütte', ele: 2000 }, room, far])).toEqual([
      far,
      { ...at, lng: 11.0003, name: 'Hütte', ele: 2000, winterRoom: 'yes', winterBeds: 8 },
    ]);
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
    expect(store.zoneFeatures('2027-01-15').features.map((f) => f.properties.category)).toEqual(['restricted', 'closed']);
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

describe('Bundled huts', () => {
  const huts: Hut[] = JSON.parse(readFileSync('public/places/huts.json', 'utf8'));
  const metres = (a: { lng: number; lat: number }, b: { lng: number; lat: number }) =>
    Math.hypot((a.lng - b.lng) * 76_000, (a.lat - b.lat) * 111_320);

  it.each([
    ['Franz-Senn-Hütte', 11.1687, 47.0851, 2147],
    ['Bremer Hütte', 11.2633, 46.9949, 2413],
    ['Zittauer Hütte', 12.1242, 47.1628, 2328],
    ['Stuttgarter Hütte', 10.2047, 47.1803, 2310],
    ['Bordierhütte', 7.8498, 46.1446, 2886],
  ])('has the %s with its height and phone number', (name, lng, lat, ele) => {
    const hut = huts.find((h) => h.name === name && metres(h, { lng, lat }) < 100);
    expect(hut).toMatchObject({ kind: 'hut', ele, phone: expect.stringMatching(/^\+4[13]/) });
  });

  it('puts the huts of the search where they stand', () => {
    // Not mapped as a hut
    const pois = ALPS_POIS.filter((p) => p.kind === 'hut' && p.id !== 'poi-mauritzalm');
    expect(pois.filter((p) => !huts.some((h) => metres(h, p) < 60)).map((p) => p.name)).toEqual([]);
  });

  // Both lists come from the same map data, so a gap means that a part of it was lost
  it('has every hut that the search for tours knows', async () => {
    const r = await PackedReader.open(new Uint8Array(readFileSync('public/trails/goals.bin')).buffer);
    const [count] = r.uints(3);
    const [x, y] = [r.sums(count), r.sums(count)];
    r.uints(count);
    const kind = r.uints(count);
    const known = Array.from(kind).flatMap((k, i) => (/hut|bivy/.test(GOAL_KINDS[k & 7]) ? [i] : []));
    const missing = known.filter((i) => {
      const lng = ((x[i] + 0.5) / 2 ** 23) * 360 - 180;
      const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y[i] + 0.5)) / 2 ** 23))) * 180) / Math.PI;
      return !huts.some((h) => Math.abs(h.lat - lat) < 0.002 && metres(h, { lng, lat }) < 200);
    });
    expect(known.length).toBeGreaterThan(5000);
    expect(missing.length).toBeLessThan(known.length / 100);
  });
});

describe('Bundled protected areas', () => {
  const store = new PlaceStore('/');
  store.zones = ['zones', 'reserves'].flatMap((name) => JSON.parse(readFileSync(`public/places/${name}.json`, 'utf8')) as Zone[]);

  // Large areas have long outlines, so they are the first to go when a part of the map data is lost
  it.each([
    ['Naturpark Karwendel', 11.45, 47.42],
    ['Hochgebirgs-Naturpark Zillertaler Alpen', 11.8, 47.03],
    ['Naturschutzgebiet Arnspitze', 11.2, 47.4],
    ['Nationalpark Berchtesgaden', 12.92, 47.55],
    ['Nationalpark Hohe Tauern', 12.7, 47.1],
    ['Nationalpark Gesäuse', 14.62, 47.56],
    ['Naturpark Texelgruppe', 11.05, 46.75],
    ['Naturpark Fanes-Sennes-Prags', 12.05, 46.65],
    ['Naturpark Drei Zinnen', 12.31, 46.65],
    ['Stelvio', 10.55, 46.48],
    ['Parco Nazionale Gran Paradiso', 7.3, 45.53],
    ['Parc national de la Vanoise', 6.8, 45.4],
    ['Parc national des Écrins', 6.35, 44.9],
    ['Triglavski narodni park', 13.84, 46.38],
    ['Schweizerischer Nationalpark', 10.2, 46.66],
    ['Sihlwald', 8.55, 47.26],
  ])('has %s', (name, lng, lat) => {
    expect(store.zonesAt(lng, lat).map((z) => z.name).join(' | ')).toContain(name);
  });
});
