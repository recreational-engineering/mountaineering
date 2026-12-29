import { describe, expect, it } from 'vitest';
import {
  aspectsToBitmask,
  bitmaskToAspects,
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
