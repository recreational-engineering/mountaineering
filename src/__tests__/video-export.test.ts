import { describe, expect, it } from 'vitest';
import { LAYER_LEGENDS } from '../config/scales';
import type { LayerId } from '../types';
import { buildVideoNotes, parseLegendGradient } from '../video/composer';
import {
  buildVideoSteps,
  defaultVideoRange,
  clockAt,
  framesPerInterval,
  lastFrame,
  momentAtFrame,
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

  it('runs at 30 fps with a drawn frame on every real forecast hour and even steps between', () => {
    expect(VIDEO_FPS).toBe(30);
    for (const n of [2, 25, 120]) {
      const steps = Array.from({ length: n }, (_, i) => {
        const time = new Date(Date.UTC(2026, 11, 30, i)).toISOString();
        return { time: time.slice(0, 16), date: time.slice(0, 10), hour: Number(time.slice(11, 13)) };
      });
      const per = framesPerInterval(n);
      expect(per).toBeGreaterThanOrEqual(8);
      for (const i of [0, 1, n - 1]) {
        expect(momentAtFrame(steps, i * per)).toMatchObject({ from: steps[i], t: 0 });
        expect(clockAt(momentAtFrame(steps, i * per)).time).toBe(steps[i].time);
      }
      const pos = Array.from({ length: per + 1 }, (_, f) => {
        const m = momentAtFrame(steps, f);
        return steps.indexOf(m.from) + m.t;
      });
      for (let f = 1; f <= per; f++) expect(pos[f] - pos[f - 1]).toBeCloseTo(1 / per);
      expect(videoDurationS(n)).toBeGreaterThan(lastFrame(n) / VIDEO_FPS);
    }
  });

  it('runs the clock on across midnight without running ahead', () => {
    const steps = buildVideoSteps(times, '2026-12-31T23:00', '2027-01-01T00:00');
    const at = (t: number) => clockAt({ from: steps[0], to: steps[1], t });
    expect(at(0.34).time).toBe('2026-12-31T23:20');
    expect(at(0.99)).toMatchObject({ time: '2026-12-31T23:50', date: '2026-12-31', hour: 23 });
  });

  it('names the file after its range', () => {
    const steps = buildVideoSteps(times, '2026-12-31T06:00', '2027-01-01T18:00');
    expect(videoFileName(steps[0], steps[steps.length - 1], '.mp4')).toBe(
      'mountaineering-2026-12-31-06h-to-2027-01-01-18h.mp4'
    );
  });
});

describe('video legend and notes', () => {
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

  it('shows a note only with avalanche layers, and no data credits', () => {
    expect(buildVideoNotes(['cloud', 'wind'])).toEqual([]);
    for (const id of ['avalanche-detail', 'avalanche-official'] as LayerId[]) {
      const notes = buildVideoNotes(['wind', id]);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain('Green ≠ safe');
      expect(notes[0]).not.toMatch(/©|OpenStreetMap|Open-Meteo|Interpolated/);
    }
  });
});
