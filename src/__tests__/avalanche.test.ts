import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatLocalDate } from '../config/alps';
import {
  aspectsToBitmask,
  AvalancheService,
  bitmaskToAspects,
  buildFetchDates,
  findRegionAtPoint,
  parseCaamlBulletins,
} from '../data/avalanche';
import type {
  EawsRegionProperties,
  GeoJsonFeatureCollection,
  GeoJsonGeometry,
} from '../types';

describe('EAWS Avalanche parsing & spatial lookup', () => {
  it('parses CAAMLv6 elevation-split bulletins and extracts max danger, critical elevation & aspects', () => {
    const payload = {
      bulletins: [
        {
          publicationTime: '2026-12-24T16:00:00Z',
          validTime: {
            startTime: '2026-12-24T16:00:00Z',
            endTime: '2026-12-25T16:00:00Z',
          },
          dangerRatings: [
            { mainValue: 'considerable', elevation: { upperBound: '1800' } },
            { mainValue: 'high', elevation: { lowerBound: '1800' } },
          ],
          avalancheProblems: [
            {
              problemType: 'wind_slab',
              aspects: ['N', 'NE', 'E'],
              elevation: { lowerBound: '2000' },
            },
          ],
          regions: [{ regionID: 'AT-07-27', name: 'Deferegger Alps East' }],
          highlights: 'Critical wind slab situation.',
        },
      ],
    };

    const map = parseCaamlBulletins(payload, 'AT-07', '2026-12-25');
    const reg = map.get('AT-07-27');
    expect(reg).toBeDefined();
    expect(reg?.maxLevel).toBe(4);
    expect(reg?.numericDL).toBe(4);
    expect(reg?.dangerLabel).toBe('4 · High');
    expect(reg?.criticalElevationM).toBe(1800);
    expect(reg?.elevationDirection).toBe('above');
    expect(reg?.publicationTime).toBe('2026-12-24T16:00:00Z');
    expect(reg?.criticalAspects).toEqual(['N', 'NE', 'E']);
    expect(reg?.problems[0].label).toBe('Wind slab');
    expect(reg?.highlights).toBe('Critical wind slab situation.');
  });

  it('parses SLF CH sub-levels (minus / neutral / plus) into numericLevel and subdivision', () => {
    const payload = {
      bulletins: [
        {
          dangerRatings: [
            {
              mainValue: 'considerable',
              customData: { CH: { subdivision: 'minus' } },
            },
          ],
          regions: [{ regionID: 'CH-1', name: 'Region Minus' }],
        },
        {
          dangerRatings: [
            {
              mainValue: 'considerable',
              customData: { CH: { subdivision: 'neutral' } },
            },
          ],
          regions: [{ regionID: 'CH-2', name: 'Region Neutral' }],
        },
        {
          dangerRatings: [
            {
              mainValue: 'considerable',
              customData: { CH: { subdivision: 'plus' } },
            },
          ],
          regions: [{ regionID: 'CH-3', name: 'Region Plus' }],
        },
      ],
    };

    const map = parseCaamlBulletins(payload, 'CH', '2026-12-25');
    expect(map.get('CH-1')?.numericDL).toBeCloseTo(2.67, 2);
    expect(map.get('CH-1')?.subdivision).toBe('minus');
    expect(map.get('CH-1')?.ratings[0].numericLevel).toBeCloseTo(2.67, 2);

    expect(map.get('CH-2')?.numericDL).toBeCloseTo(3.0, 2);
    expect(map.get('CH-2')?.subdivision).toBe('neutral');

    expect(map.get('CH-3')?.numericDL).toBeCloseTo(3.33, 2);
    expect(map.get('CH-3')?.subdivision).toBe('plus');
  });

  it('parses AM/PM validTimePeriod (earlier, later, all_day)', () => {
    const payload = {
      bulletins: [
        {
          dangerRatings: [
            { mainValue: 'moderate', validTimePeriod: 'earlier' },
            { mainValue: 'high', validTimePeriod: 'later' },
          ],
          regions: [{ regionID: 'AT-07-01', name: 'Daytime Warming' }],
        },
        {
          dangerRatings: [
            { mainValue: 'considerable', validTimePeriod: 'all_day' },
          ],
          regions: [{ regionID: 'AT-07-02', name: 'All Day' }],
        },
      ],
    };

    const map = parseCaamlBulletins(payload, 'AT-07', '2026-12-25');
    expect(map.get('AT-07-01')?.amLevel).toBe(2);
    expect(map.get('AT-07-01')?.pmLevel).toBe(4);
    expect(map.get('AT-07-02')?.amLevel).toBe(3);
    expect(map.get('AT-07-02')?.pmLevel).toBe(3);
  });

  it('parses treeline critical elevation and upperBound direction', () => {
    const payload = {
      bulletins: [
        {
          dangerRatings: [
            { mainValue: 'considerable', elevation: { lowerBound: 'treeline' } },
          ],
          regions: [{ regionID: 'IT-32-BZ-01', name: 'Treeline Above' }],
        },
        {
          dangerRatings: [
            { mainValue: 'moderate', elevation: { upperBound: '2200' } },
          ],
          regions: [{ regionID: 'IT-32-BZ-02', name: 'Below 2200' }],
        },
        {
          dangerRatings: [{ mainValue: 'low' }],
          regions: [{ regionID: 'IT-32-BZ-03', name: 'All Elevations' }],
        },
      ],
    };

    const map = parseCaamlBulletins(payload, 'IT-32-BZ', '2026-12-25');
    expect(map.get('IT-32-BZ-01')?.criticalElevationM).toBe(1900);
    expect(map.get('IT-32-BZ-01')?.elevationDirection).toBe('above');

    expect(map.get('IT-32-BZ-02')?.criticalElevationM).toBe(2200);
    expect(map.get('IT-32-BZ-02')?.elevationDirection).toBe('below');

    expect(map.get('IT-32-BZ-03')?.criticalElevationM).toBeNull();
    expect(map.get('IT-32-BZ-03')?.elevationDirection).toBe('all');
  });

  it('encodes and decodes 8-sector aspect bitmasks cleanly', () => {
    expect(aspectsToBitmask(['N'])).toBe(1);
    expect(aspectsToBitmask(['NE'])).toBe(2);
    expect(aspectsToBitmask(['E'])).toBe(4);
    expect(aspectsToBitmask(['SE'])).toBe(8);
    expect(aspectsToBitmask(['S'])).toBe(16);
    expect(aspectsToBitmask(['SW'])).toBe(32);
    expect(aspectsToBitmask(['W'])).toBe(64);
    expect(aspectsToBitmask(['NW'])).toBe(128);

    const mask = aspectsToBitmask(['NW', 'N', 'NE', 'E']);
    expect(mask).toBe(128 | 1 | 2 | 4);
    expect(bitmaskToAspects(mask)).toEqual(['N', 'NE', 'E', 'NW']);
    expect(bitmaskToAspects(0)).toEqual([]);
  });

  it('finds micro-region containing a geographic point', () => {
    const fc: GeoJsonFeatureCollection<GeoJsonGeometry, EawsRegionProperties> = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { id: 'CH-1', regionGroup: 'CH', bbox: [7, 45.5, 8, 46.5] },
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [7, 45.5],
                [8, 45.5],
                [8, 46.5],
                [7, 46.5],
                [7, 45.5],
              ],
            ],
          },
        },
      ],
    };

    expect(findRegionAtPoint(fc, 7.65, 45.97)?.properties.id).toBe('CH-1');
    expect(findRegionAtPoint(fc, 9.5, 46.0)).toBeNull();
  });
});

describe('the bulletin of the selected day', () => {
  afterEach(() => vi.unstubAllGlobals());

  const day = (offset: number) => {
    const now = new Date();
    return formatLocalDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 12));
  };
  const [today, tomorrow] = [day(0), day(1)];
  const TIROL: [number, number, number, number] = [11.3, 47.1, 11.5, 47.4];

  const bulletin = (date: string, mainValue: string, region: string) => ({
    validTime: {
      startTime: new Date(Date.parse(`${date}T16:00:00Z`) - 86400_000).toISOString(),
      endTime: `${date}T16:00:00Z`,
    },
    dangerRatings: [{ mainValue }],
    regions: [{ regionID: region, name: region }],
  });

  /** Files by day and region group. Everything else does not exist. */
  function serve(files: Record<string, object[]>) {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      asked.push(url);
      const key = /(\d{4}-\d\d-\d\d-[A-Z0-9-]+)\.json$/.exec(url)?.[1] ?? '';
      return files[key] ? new Response(JSON.stringify({ bulletins: files[key] })) : new Response('', { status: 404 });
    });
    return asked;
  }

  const regionOf = async (service: AvalancheService) => {
    const { geojson } = await service.load(today);
    return geojson.features.find((f) => f.properties.id.startsWith('AT-07-') && inView(f.properties.bbox))!.properties.id;
  };
  const inView = (b?: number[]) => !!b && b[0] <= TIROL[2] && b[2] >= TIROL[0] && b[1] <= TIROL[3] && b[3] >= TIROL[1];

  it('asks for the selected day first', () => {
    const now = new Date(2026, 11, 31, 9);
    expect(buildFetchDates('2027-01-01', now)).toEqual(['2027-01-01', '2026-12-31', '2026-12-30']);
    expect(buildFetchDates('2026-12-31', now)).toEqual(['2026-12-31', '2026-12-30']);
    expect(buildFetchDates('2027-01-04', now)[0]).toBe('2027-01-01');
  });

  it("shows tomorrow's bulletin for tomorrow, and says so when only today's exists", async () => {
    serve({});
    const id = await regionOf(new AvalancheService());

    serve({
      [`${today}-AT-07`]: [bulletin(today, 'low', id)],
      [`${tomorrow}-AT-07`]: [bulletin(tomorrow, 'high', id)],
    });
    const both = new AvalancheService();
    await both.load(tomorrow);
    expect(both.getAllBulletins()[0]).toMatchObject({ maxLevel: 4, isForOtherDay: false });
    expect(both.getOtherDaysInView(TIROL)).toEqual([]);

    serve({ [`${today}-AT-07`]: [bulletin(today, 'low', id)] });
    const older = new AvalancheService();
    await older.load(tomorrow);
    expect(older.getAllBulletins()[0]).toMatchObject({ maxLevel: 1, isForOtherDay: true });
    expect(older.getOtherDaysInView(TIROL)).toEqual([today]);
    await older.load(today);
    expect(older.getOtherDaysInView(TIROL)).toEqual([]);
  });

  it('does not let a slow answer for another day replace the current one', async () => {
    serve({});
    const id = await regionOf(new AvalancheService());
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.stubGlobal('fetch', async (url: string) => {
      const date = url.includes(`${tomorrow}-AT-07.json`) ? tomorrow : url.includes(`${today}-AT-07.json`) ? today : null;
      if (!date) return new Response('', { status: 404 });
      if (date === tomorrow) await gate;
      return new Response(JSON.stringify({ bulletins: [bulletin(date, date === today ? 'low' : 'high', id)] }));
    });
    const service = new AvalancheService();
    const slow = service.load(tomorrow);
    await service.load(today);
    release();
    await slow;
    expect(service.getAllBulletins()[0].maxLevel).toBe(1);
  });

  it('marks areas without a bulletin, and keeps their saved one', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    });
    serve({});
    const id = await regionOf(new AvalancheService());
    const files = {
      [`${today}-AT-07`]: [bulletin(today, 'high', id)],
      [`${today}-CH`]: [bulletin(today, 'low', 'CH-7114')],
    };
    serve(files);
    await new AvalancheService().load(today);

    serve({ [`${today}-CH`]: files[`${today}-CH`] });
    const partial = new AvalancheService();
    const { geojson } = await partial.load(today);
    expect(partial.getAllBulletins().find((b) => b.regionId === id)?.maxLevel).toBe(4);
    // The map hatches every area with level 0
    const missing = geojson.features.filter((f) => f.properties.dangerLevel === 0);
    expect(missing.length).toBeGreaterThan(100);
    expect(missing.some((f) => f.properties.id === id)).toBe(false);
  });
});
