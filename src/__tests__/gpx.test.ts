import { describe, expect, it } from 'vitest';
import { exportTourToGpx, parseGpxTrack, thinTrack } from '../data/gpx';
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

    const parsed = parseGpxTrack(xml).points;
    expect(parsed).toHaveLength(2);
    expect(parsed[0].lat).toBeCloseTo(46.020712, 5);
    expect(parsed[0].lng).toBeCloseTo(7.749123, 5);
    expect(parsed[0].elevation).toBeCloseTo(1608.4, 1);
    expect(parsed[1].elevation).toBeCloseTo(4478.0, 1);
  });

  it('parses self-closing rtept tags', () => {
    const xml = `<gpx><rte><rtept lat="47.0" lon="11.1"/><rtept lat="47.1" lon="11.2"/></rte></gpx>`;
    const parsed = parseGpxTrack(xml).points;
    expect(parsed).toHaveLength(2);
    expect(parsed[1]).toEqual({ lat: 47.1, lng: 11.2, elevation: undefined });
  });

  const pts = (n: number, lat = 47, attrs = '') =>
    Array.from({ length: n }, (_, i) => `<trkpt lat="${lat + i * 0.001}" lon="11"${attrs}><ele>${1000 + i}</ele></trkpt>`).join('');

  it('reads what devices and tour websites write', () => {
    // Garmin puts lon first and adds extensions, others use prefixes or CDATA names
    const garmin = `<gpx><trk><name><![CDATA[A > B]]></name><trkseg><trkpt lon="11.1" lat="47.0"><ele>1200.5</ele><time>2026-01-01T00:00:00Z</time><extensions><ns3:hr>120</ns3:hr></extensions></trkpt><trkpt lon="11.2" lat="47.1"></trkpt></trkseg></trk></gpx>`;
    expect(parseGpxTrack(garmin).points).toEqual([
      { lat: 47, lng: 11.1, elevation: 1200.5 },
      { lat: 47.1, lng: 11.2, elevation: undefined },
    ]);
    const prefixed = `<gpx:gpx><gpx:trk><gpx:trkseg><gpx:trkpt lat='47' lon='11'><gpx:ele>900</gpx:ele></gpx:trkpt><gpx:trkpt lat='47.1' lon='11'/></gpx:trkseg></gpx:trk></gpx:gpx>`;
    expect(parseGpxTrack(prefixed).points.map((p) => p.elevation)).toEqual([900, undefined]);
    const route = `<gpx><rte><rtept lat="47" lon="11"><extensions><gpxx:RoutePointExtension><gpxx:rpt lat="47.01" lon="11.01"/><gpxx:rpt lat="47.02" lon="11"/></gpxx:RoutePointExtension></extensions></rtept><rtept lat="47.03" lon="11"/></rte></gpx>`;
    expect(parseGpxTrack(route).points.map((p) => p.lat)).toEqual([47, 47.01, 47.02, 47.03]);
    expect(parseGpxTrack('<html>Not found</html>')).toEqual({ points: [], leftOut: 0 });
  });

  it('joins the way up and down, and leaves out tracks somewhere else', () => {
    const file = (...lats: number[]) =>
      `<gpx>${lats.map((lat, i) => `<trk><trkseg>${pts(10 + i, lat)}</trkseg></trk>`).join('')}</gpx>`;
    expect(parseGpxTrack(file(47, 47.01))).toMatchObject({ leftOut: 0, points: { length: 21 } });
    const apart = parseGpxTrack(file(47, 48));
    expect(apart.leftOut).toBe(1);
    expect(apart.points).toHaveLength(11);
    expect(apart.points[0].lat).toBe(48);
  });

  it('takes heights of 0 everywhere as missing', () => {
    const xml = `<gpx><trk><trkseg>${pts(3).replace(/<ele>\d+/g, '<ele>0.0')}</trkseg></trk></gpx>`;
    expect(parseGpxTrack(xml).points.every((p) => p.elevation === undefined)).toBe(true);
  });

  it('thins a long track without moving its line', () => {
    // Hairpins of 40 m every 100 m, one point per 5 m
    const track = Array.from({ length: 4000 }, (_, i) => ({
      lat: 47 + (i * 2) / 111_195,
      lng: 11 + (20 * Math.asin(Math.sin(i / 8))) / 75_000,
      elevation: 1000 + i / 4,
    }));
    const thin = thinTrack(track, 1000);
    expect(thin.length).toBeLessThanOrEqual(1000);
    expect(thin.length).toBeGreaterThan(100);
    expect(thin[0]).toBe(track[0]);
    expect(thin.at(-1)).toBe(track.at(-1));
    for (const p of track) {
      const i = Math.max(1, thin.findIndex((q) => q.lat >= p.lat));
      const [a, b] = [thin[i - 1], thin[i]];
      const t = b.lat > a.lat ? (p.lat - a.lat) / (b.lat - a.lat) : 0;
      expect(Math.abs(a.lng + (b.lng - a.lng) * t - p.lng) * 75_000).toBeLessThan(5);
    }
    expect(thinTrack(track, 50).length).toBeLessThanOrEqual(50);
  });
});
