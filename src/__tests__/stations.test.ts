import { describe, expect, it } from 'vitest';
// @ts-expect-error A script without types
import { readEuregio, readGeosphere, readSlf, readSlfByHand, withoutDoubles } from '../../scripts/stations-read.mjs';
import { forecastAtReading, stationLabel, stationTime, StationStore, type Station } from '../data/stations';
import type { PointInspection, WeatherPointSample } from '../types';
import { buildExpandedInspectorHtml } from '../ui/inspector-card';

const NOW = Date.parse('2026-12-31T08:40:00Z');

/** Raw answers of the services, recorded on 2026-12-31 and shortened. */
const SLF_PLACE = { code: 'ADE2', label: 'Engstligenalp', lon: 7.5826321, lat: 46.4343712, elevation: 2304 };
const slfRow = (time: string, HS: number | null, wind: number | null = null) => ({
  station_code: 'ADE2',
  measure_date: time,
  HS,
  TA_30MIN_MEAN: 3.59,
  VW_30MIN_MEAN: wind,
  VW_30MIN_MAX: wind && 7.941,
  DW_30MIN_MEAN: 178.3,
});

describe('measurements of weather stations', () => {
  it('reads the SLF: newest values, change of the snow height, wind in km/h', () => {
    const rows = [slfRow('2026-12-30T09:00:00Z', 78.6), slfRow('2026-12-31T08:00:00Z', 81.8, 2.156), slfRow('2026-12-31T08:30:00Z', null)];
    expect(readSlf([SLF_PLACE], rows, NOW)).toEqual([
      { id: 'slf-ADE2', source: 'slf', name: 'Engstligenalp', lng: 7.58263, lat: 46.43437, ele: 2304, at: '2026-12-31T08:00:00.000Z', snow: 82, change24: 3, temp: 3.6, wind: 8, gust: 29, dir: 178 },
    ]);
    // A station that has been silent since yesterday shows nothing
    expect(readSlf([SLF_PLACE], rows.slice(0, 1), NOW)).toEqual([]);
    const byHand = { station_code: 'ADE2', measure_date: '2026-12-31T06:00:00Z', HS: 79, HN_1D: 3, HNW_1D: null };
    expect(readSlfByHand([SLF_PLACE], [byHand], NOW)).toMatchObject([{ snow: 79, new24: 3 }]);
  });

  it('reads GeoSphere: the last value of each sensor that is not too old', () => {
    const meta = { stations: [{ id: '11320', name: 'ST.ANTON/ARLBERG', lat: 47.13139, lon: 10.26667, altitude: 1304 }] };
    const current = {
      timestamps: ['2026-12-16T05:10+00:00', '2026-12-31T06:50+00:00', '2026-12-31T08:30+00:00'],
      features: [
        { properties: { station: '11320', parameters: { SCHNEE: { data: [90, 7, null] }, FF: { data: [null, null, 5] }, TL: { data: [9, null, null] } } } },
      ],
    };
    expect(readGeosphere(meta, current, NOW)).toEqual([
      { id: 'geosphere-11320', source: 'geosphere', name: 'St.Anton/Arlberg', lng: 10.26667, lat: 47.13139, ele: 1304, at: '2026-12-31T08:30:00.000Z', snow: 7, wind: 18 },
    ]);
  });

  it('reads the stations of Tirol and leaves out values that cannot be true', () => {
    const feature = (properties: object) => ({
      features: [{ id: 'a', geometry: { coordinates: [11.64, 47.21, 2020] }, properties: { name: 'Lämmerbichlalm', operator: 'LWD Tirol', date: '2026-12-31T09:20:00+01:00', ...properties } }],
    });
    expect(readEuregio(feature({ HS: 88.6, HSD24: -4.65, LT: -0.6, WG: 4.922, WR: 135.7 }), NOW)).toMatchObject([
      { at: '2026-12-31T08:20:00.000Z', operator: 'LWD Tirol', snow: 89, change24: -5, temp: -0.6, wind: 5, dir: 136 },
    ]);
    expect(readEuregio(feature({ HS: -999, LT: 80 }), NOW)).toEqual([]);
    expect(readEuregio(feature({ HS: 50, date: '2026-12-29T09:20:00+01:00' }), NOW)).toEqual([]);
    expect(readEuregio(feature({ HS: 50, date: undefined }), NOW)).toEqual([]);
  });

  it('keeps one of two entries for the same station, the one with snow', () => {
    const at = { lng: 11, lat: 47, ele: 2000 };
    const kept = withoutDoubles([{ ...at, source: 'geosphere', wind: 5 }, { ...at, source: 'euregio', snow: 80 }, { ...at, lng: 11.01, source: 'geosphere', wind: 9 }]);
    expect(kept.map((s: Station) => [s.source, s.lng])).toEqual([['euregio', 11], ['geosphere', 11.01]]);
  });
});

const station: Station = { id: 'slf-X', source: 'slf', name: 'Station', lng: 11, lat: 47, ele: 2300, at: '2026-12-31T08:40:00Z', snow: 82, change24: -3, wind: 12, dir: 180 };

describe('weather stations in the app', () => {
  it('compares a reading with the forecast of the nearest hour', () => {
    expect(stationTime(station)).toEqual({ date: '2026-12-31', clock: '09:40' });
    const hours = ['2026-12-31T09:00', '2026-12-31T10:00', '2027-01-01T10:00'].map((time) => ({ time }) as WeatherPointSample);
    expect(forecastAtReading(station, hours)?.time).toBe('2026-12-31T10:00');
    expect(forecastAtReading({ ...station, at: '2026-12-31T23:50:00Z' }, hours)).toBeNull();
    expect(stationLabel(station)).toBe('82 cm\n12 km/h');
    expect(stationLabel({ ...station, snow: undefined })).toBe('12 km/h');
  });

  it('finds the station at a pin only when it is close', () => {
    const store = new StationStore('');
    store.stations = [station];
    expect(store.near(11.0005, 47, 60)).toBe(station);
    expect(store.near(11.002, 47, 60)).toBeNull();
    expect(store.features().features).toHaveLength(1);
  });

  it('shows measured values beside the forecast, with the time and the source', () => {
    const forecast = { snowDepthCm: 70.4, freshSnow24hCm: 0, windSpeedKmh: 20.2, windDirectionDeg: 90, windGustsKmh: 30, temperatureC: -4 } as WeatherPointSample;
    const html = (value: PointInspection['station']) =>
      buildExpandedInspectorHtml(
        {
          dem: { lng: 11, lat: 47, elevation: 2300, slopeDeg: 10, aspectDeg: 0, aspectCardinal: 'N' },
          weather: null,
          avalanche: null,
          slabs: null,
          weatherLoading: false,
          station: value,
        } as PointInspection,
        'winter',
        false
      ).replace(/<[^>]*>|\s+/g, ' ').replace(/\s+/g, ' ');
    const text = html({ reading: station, forecast });
    expect(text).toContain('Snow height 82 cm 70 cm');
    expect(text).toContain('Change 24 h −3 cm –');
    expect(text).toContain('Wind 12 km/h S 20 km/h E');
    expect(text).toContain('09:40');
    expect(text).toContain('WSL Institute for Snow and Avalanche Research SLF');
    expect(text).not.toContain('Gusts 0');
    expect(html({ reading: station, forecast: null })).toContain('Snow height 82 cm –');
    expect(html(null)).not.toContain('Weather station');
  });
});
