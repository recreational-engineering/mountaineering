import { describe, expect, it } from 'vitest';
import { formatSliderTime, HourScrubber, hoursNearestFirst } from '../ui/hour-scrubber';

describe('time slider', () => {
  it('writes the time in steps of 10 minutes', () => {
    expect([0, 9, 13.33, 13.4, 13.97, 23].map(formatSliderTime)).toEqual([
      '00:00',
      '09:00',
      '13:20',
      '13:20',
      '14:00',
      '23:00',
    ]);
  });

  it('starts the day with the hours next to the selected one', () => {
    const hours = hoursNearestFirst(12);
    expect(hours.slice(0, 3).sort((a, b) => a - b)).toEqual([11, 12, 13]);
    expect(new Set(hours).size).toBe(24);
  });

  it('follows a drag at once and reports the nearest full hour', () => {
    const s = new HourScrubber(12);
    s.drag(12.1, 0);
    expect(s.tick(0)).toBe(12.1);
    s.drag(12.7, 16);
    expect(s.tick(16)).toBe(12.7);
    expect(s.hour).toBe(13);
    expect(s.isGliding).toBe(false);
  });

  it('glides to the full hour after a drag and ends exactly there', () => {
    const s = new HourScrubber(12);
    s.drag(12.2, 0);
    s.drag(13.4, 10);
    s.tick(10);
    s.release(20);
    const positions = [20, 100, 200, 300].map((t) => s.tick(t));
    for (let i = 1; i < positions.length; i++) expect(positions[i]).toBeLessThan(positions[i - 1]);
    expect(positions.at(-1)).toBeGreaterThan(13);
    expect(s.tick(20 + 600)).toBe(13);
    expect(s.isGliding).toBe(false);
  });

  it('leads to a click on the track in 300 to 600 ms, without a jump', () => {
    for (const goal of [13.4, 22.8]) {
      const s = new HourScrubber(12);
      s.drag(goal, 0);
      expect(s.tick(0)).toBe(12);
      const before = s.tick(80);
      s.release(80);
      expect(s.tick(80)).toBe(before);
      s.tick(80 + 290);
      expect(s.isGliding).toBe(true);
      expect(s.tick(80 + 600)).toBe(Math.round(goal));
    }
  });

  it('lets the last action win', () => {
    const s = new HourScrubber(12);
    s.glideTo(20, 0);
    s.tick(100);
    s.glideTo(10, 100);
    expect(s.hour).toBe(10);
    s.drag(s.position, 150);
    expect(s.isGliding).toBe(false);
    s.jumpTo(7);
    expect([s.position, s.hour, s.isDragging]).toEqual([7, 7, false]);
    s.release(200);
    expect(s.tick(5000)).toBe(7);
  });

  it('stays within the day', () => {
    const s = new HourScrubber(23);
    s.glideTo(24, 0);
    expect(s.tick(1000)).toBe(23);
    s.glideTo(-5, 1000);
    expect(s.tick(2000)).toBe(0);
  });

  it('jumps when the user prefers reduced motion', () => {
    const s = new HourScrubber(12, () => true);
    s.drag(15.4, 0);
    expect(s.tick(0)).toBe(15.4);
    s.release(10);
    expect(s.tick(10)).toBe(15);
  });
});
