import { describe, expect, it } from 'vitest';
import { findRegionAtPoint, parseCaamlBulletins } from '../data/avalanche';
import type {
  EawsRegionProperties,
  GeoJsonFeatureCollection,
  GeoJsonGeometry,
} from '../types';

describe('EAWS Avalanche parsing & spatial lookup', () => {
  it('parses CAAMLv6 elevation-split bulletins and extracts max danger & aspects', () => {
    const payload = {
      bulletins: [
        {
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
    expect(reg?.dangerLabel).toBe('4 · High');
    expect(reg?.criticalAspects).toEqual(['N', 'NE', 'E']);
    expect(reg?.problems[0].label).toBe('Wind slab');
    expect(reg?.highlights).toBe('Critical wind slab situation.');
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
