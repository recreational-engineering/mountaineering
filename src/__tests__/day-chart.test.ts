import { describe, expect, it } from 'vitest';
import type { WeatherPointSample } from '../types';
import { buildDayChartHtml } from '../ui/day-chart';

const day = Array.from({ length: 24 }, (_, h) => ({
  time: `2027-01-01T${String(h).padStart(2, '0')}:00`,
  temperatureC: h - 12,
  windGustsKmh: h * 2,
  precipMm: h === 9 ? 1.5 : 0,
  cloudTotal: h < 12 ? 100 : 0,
})) as WeatherPointSample[];

describe('the day at the pin', () => {
  it('shows every hour with its values, and marks the selected one', () => {
    const html = buildDayChartHtml(day, 14);
    expect(html.match(/data-hour=/g)).toHaveLength(24);
    expect(html).toContain('14:00 · 2 °C · gusts 28 km/h · 0.0 mm · cloud 0%');
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html).toMatch(/data-hour="14"[^>]*aria-pressed="true"/);
    expect(html).toContain('−12 to 11 °C');
    expect(html).toContain('1.5 mm');
  });

  it('puts bars and points at their hour, also when hours are missing', () => {
    const html = buildDayChartHtml(day.slice(6), 14);
    expect(html).toContain('<rect x="9.12"');
    expect(html).toContain('points="6.5,');
    expect(html).not.toMatch(/NaN|undefined/);
  });

  it('adds the hours with sun, also without a forecast', () => {
    const sun = Array.from({ length: 24 }, (_, h) => (h >= 10 && h < 14 ? 60 : h === 14 ? 30 : 0));
    const html = buildDayChartHtml([], 12, sun);
    expect(html).toContain('up to 4.5 h');
    expect(html).toContain('14:00 · sun 30 min');
    expect(html.match(/data-hour=/g)).toHaveLength(24);
    expect(buildDayChartHtml(day, 12, sun)).toContain('cloud 0% · sun 60 min');
  });

  it('shows nothing without a forecast', () => {
    expect(buildDayChartHtml([], 12)).toBe('');
  });
});
