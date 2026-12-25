import { describe, expect, it } from 'vitest';
import { exportTourToGpx, parseGpxWaypoints } from '../data/gpx';
import type { TourWaypoint } from '../types';

describe('GPX 1.1 import/export', () => {
  it('roundtrips waypoints with XML escaping and elevation', () => {
    const waypoints: TourWaypoint[] = [
      { id: '1', lng: 7.749123, lat: 46.020712, elevation: 1608.4, slopeDeg: 8, label: 'Zermatt' },
      { id: '2', lng: 7.658611, lat: 45.976412, elevation: 4478.0, slopeDeg: 42, label: 'Horn & Ridge' },
    ];

    const xml = exportTourToGpx(waypoints, 'Matterhorn <North>');
    expect(xml).toContain('Matterhorn &lt;North&gt;');
    expect(xml).toContain('Horn &amp; Ridge');

    const parsed = parseGpxWaypoints(xml);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].lat).toBeCloseTo(46.020712, 5);
    expect(parsed[0].lng).toBeCloseTo(7.749123, 5);
    expect(parsed[0].elevation).toBeCloseTo(1608.4, 1);
    expect(parsed[1].elevation).toBeCloseTo(4478.0, 1);
  });

  it('parses self-closing rtept tags', () => {
    const xml = `<gpx><rte><rtept lat="47.0" lon="11.1"/><rtept lat="47.1" lon="11.2"/></rte></gpx>`;
    const parsed = parseGpxWaypoints(xml);
    expect(parsed).toHaveLength(2);
    expect(parsed[1]).toEqual({ lat: 47.1, lng: 11.2, elevation: undefined });
  });
});
