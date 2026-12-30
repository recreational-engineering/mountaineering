import { describe, expect, it } from 'vitest';
import { LAYER_LEGENDS } from '../config/scales';
import type { LayerId } from '../types';
import { buildVideoCredits, parseLegendGradient } from '../video/composer';
import {
  buildVideoSteps,
  defaultVideoRange,
  framesPerStep,
  hoursForDate,
  toStepTime,
  VIDEO_FPS,
  videoDurationS,
  videoFileName,
} from '../video/timeline';

const times = ['2026-12-30', '2026-12-31', '2027-01-01'].flatMap((d) =>
  Array.from({ length: 24 }, (_, h) => toStepTime(d, h))
);

describe('video time range', () => {
  it('uses every forecast hour from start to end, both included, across midnight and new year', () => {
    const steps = buildVideoSteps(times, '2026-12-31T22:00', '2027-01-01T01:00');
    expect(steps.map((s) => s.time)).toEqual([
      '2026-12-31T22:00',
      '2026-12-31T23:00',
      '2027-01-01T00:00',
      '2027-01-01T01:00',
    ]);
    expect(steps[2]).toMatchObject({ date: '2027-01-01', hour: 0 });
  });

  it('gives no steps when the end is before the start, and never invents missing hours', () => {
    expect(buildVideoSteps(times, '2027-01-01T01:00', '2026-12-31T22:00')).toEqual([]);
    const gap = times.filter((t) => t !== '2026-12-31T05:00');
    expect(hoursForDate(gap, '2026-12-31')).not.toContain(5);
    expect(buildVideoSteps(gap, '2026-12-31T04:00', '2026-12-31T06:00')).toHaveLength(2);
  });

  it('starts at the selected time and runs 24 hours, shifted back at the end of the forecast', () => {
    const range = defaultVideoRange(times, '2026-12-31T12:00')!;
    expect([range.start.time, range.end.time]).toEqual(['2026-12-31T12:00', '2027-01-01T12:00']);
    const late = defaultVideoRange(times, '2027-01-01T20:00')!;
    expect([late.start.time, late.end.time]).toEqual(['2026-12-31T23:00', '2027-01-01T23:00']);
    expect(defaultVideoRange([], '2027-01-01T20:00')).toBeNull();
  });

  it('keeps every step readable and the duration consistent with the frames', () => {
    for (const n of [2, 25, 120]) {
      expect(framesPerStep(n)).toBeGreaterThanOrEqual(VIDEO_FPS / 4);
      expect(framesPerStep(n)).toBeLessThanOrEqual(VIDEO_FPS);
      expect(videoDurationS(n) * VIDEO_FPS).toBeCloseTo(n * framesPerStep(n));
    }
  });

  it('names the file after its range', () => {
    const steps = buildVideoSteps(times, '2026-12-31T06:00', '2027-01-01T18:00');
    expect(videoFileName(steps[0], steps[steps.length - 1], '.mp4')).toBe(
      'mountaineering-2026-12-31-06h-to-2027-01-01-18h.mp4'
    );
  });
});

describe('video legend and credits', () => {
  it('reads every on-screen legend gradient, so the video shows the same colours', () => {
    for (const id of Object.keys(LAYER_LEGENDS) as LayerId[]) {
      const css = LAYER_LEGENDS[id].gradientCss;
      const stops = parseLegendGradient(css);
      expect(new Set(stops.map((s) => s.color))).toEqual(new Set(css.match(/#[0-9a-f]+/gi)));
      expect(stops[0].offset).toBe(0);
      expect(stops[stops.length - 1].offset).toBe(1);
      expect(stops.every((s, i) => i === 0 || s.offset >= stops[i - 1].offset)).toBe(true);
    }
  });

  it('credits the data shown and keeps the safety notes', () => {
    const opts = { basemap: 'topo', season: 'winter', inSwitzerland: false } as const;
    const plain = buildVideoCredits({ ...opts, layers: ['wind'] }).join(' ');
    expect(plain).toContain('OpenStreetMap');
    expect(plain).toContain('Open-Meteo');
    expect(plain).toContain('Planning aid only');
    expect(plain).not.toContain('EAWS');
    expect(plain).not.toContain('swisstopo');
    const risk = buildVideoCredits({ ...opts, inSwitzerland: true, layers: ['avalanche-detail'] }).join(' ');
    expect(risk).toContain('EAWS');
    expect(risk).toContain('swisstopo');
    expect(risk).toContain('Green ≠ safe');
  });
});
