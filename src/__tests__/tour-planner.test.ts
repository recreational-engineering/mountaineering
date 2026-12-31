import { afterEach, describe, expect, it } from 'vitest';
import { computeTourStats, DEFAULT_PACE, formatDuration, isSkiTour, legMinutes, scheduleTour, setPace } from '../tour/planner';
import type { TourAttribute, TourProfilePoint, TourWaypoint } from '../types';

describe('Tour planner calculations', () => {
  afterEach(() => setPace(DEFAULT_PACE));

  it('handles empty waypoint list gracefully', () => {
    const stats = computeTourStats([], []);
    expect(stats.distanceKm).toBe(0);
    expect(stats.ascentM).toBe(0);
    expect(stats.estimatedMinutes).toBe(0);
  });

  it('computes ascent, descent, max slope, and >=30° exposure accurately', () => {
    const waypoints: TourWaypoint[] = [
      { id: '1', lng: 7.7, lat: 46.0, elevation: 2000, slopeDeg: 15 },
      { id: '2', lng: 7.72, lat: 46.01, elevation: 2600, slopeDeg: 36 },
      { id: '3', lng: 7.74, lat: 46.0, elevation: 2200, slopeDeg: 22 },
    ];
    const profile: TourProfilePoint[] = [
      { distanceM: 0, lng: 7.7, lat: 46.0, elevation: 2000, slopeDeg: 15 },
      { distanceM: 1000, lng: 7.71, lat: 46.005, elevation: 2300, slopeDeg: 25 },
      { distanceM: 2000, lng: 7.72, lat: 46.01, elevation: 2600, slopeDeg: 36 },
      { distanceM: 3000, lng: 7.73, lat: 46.005, elevation: 2400, slopeDeg: 32 },
      { distanceM: 4000, lng: 7.74, lat: 46.0, elevation: 2200, slopeDeg: 18 },
    ];

    const stats = computeTourStats(waypoints, profile);
    expect(stats.distanceKm).toBeCloseTo(4, 3);
    expect(stats.ascentM).toBe(600);
    expect(stats.descentM).toBe(400);
    expect(stats.minElevationM).toBe(2000);
    expect(stats.maxElevationM).toBe(2600);
    expect(stats.maxSlopeDeg).toBe(36);
    expect(stats.steepPercent30).toBe(75);
    // Its top is on the way, so it is walked once: 1.75 h up, 0.9 h down, two breaks
    expect(stats.isOutAndBack).toBe(false);
    expect(stats.totalAscentM).toBe(600);
    expect(stats.estimatedMinutes).toBe(Math.round((1.5 + 0.5 / 2 + 2 / 3 + 0.5 / 2) * 60) + 15 + 30);
  });

  const line = (heights: number[], endLng: number): [TourWaypoint[], TourProfilePoint[]] => {
    const points = heights.map((elevation, i) => ({
      id: `${i}`, lat: 46, lng: 7.7 + ((endLng - 7.7) * i) / (heights.length - 1), elevation, slopeDeg: 10, distanceM: i * 1000,
    }));
    return [points, points];
  };

  it('adds the way back to a line that ends at its top', () => {
    const stats = computeTourStats(...line([1000, 1300, 1250, 1600], 7.74));
    expect(stats).toMatchObject({ isOutAndBack: true, ascentM: 650, descentM: 50, totalAscentM: 700, totalDescentM: 700 });
    expect(stats.distanceKm).toBeCloseTo(3, 5);
    expect(stats.totalDistanceKm).toBeCloseTo(6, 5);
    const there = legMinutes(1000, 300, false) + legMinutes(1000, -50, false) + legMinutes(1000, 350, false);
    const back = legMinutes(1000, -300, false) + legMinutes(1000, 50, false) + legMinutes(1000, -350, false);
    expect(stats.estimatedMinutes).toBe(Math.round(there + back + 30 + 15));
  });

  it('leaves loops and one-way tours as they are drawn', () => {
    expect(computeTourStats(...line([1000, 1600, 1100], 7.704)).isOutAndBack).toBe(false);
    expect(computeTourStats(...line([1000, 1600, 1100], 7.74)).isOutAndBack).toBe(false);
    // The trail network knows it better
    const [waypoints, profile] = line([1000, 1600, 1100], 7.74);
    expect(computeTourStats(waypoints, profile, { route: { isOutAndBack: true } }).totalAscentM).toBe(1100);
    const up = line([1000, 1600], 7.74);
    expect(computeTourStats(...up, { route: { isOutAndBack: false } }).totalAscentM).toBe(600);
  });

  it('takes the longer time of height and distance and half of the other one', () => {
    expect(legMinutes(4000, 600, false)).toBeCloseTo(60 * (1.5 + 0.5));
    expect(legMinutes(4000, -600, false)).toBeCloseTo(60 * 1.5);
    expect(legMinutes(2000, 800, true)).toBeCloseTo(60 * 2.25);
    expect(legMinutes(2000, -800, true)).toBeCloseTo(20 * 2.25);
  });

  it('uses the own speed for a ski descent and the own break at the top', () => {
    const [waypoints, profile] = line([1000, 1600, 1100], 7.74);
    const minutes = () => computeTourStats(waypoints, profile, { route: { isOutAndBack: false }, isSki: true }).estimatedMinutes;
    const before = minutes();
    setPace({ ...DEFAULT_PACE, topBreakMin: 60 });
    expect(minutes()).toBe(before + 30);
    setPace({ ...DEFAULT_PACE, skiDown: 600 });
    expect(minutes()).toBe(before + 25);
    expect(legMinutes(2000, 800, true)).toBeCloseTo(60 * 2.25);
  });

  it('plans breaks and passes each point again on the way back', () => {
    const points = [0, 1, 2, 3].map((i) => ({ distanceM: i * 1000, elevation: 1000 + i * 300 }));
    const s = scheduleTour(points, { isSki: false, isOutAndBack: true });
    expect(s.topIndex).toBe(3);
    expect(s.lastPassMin[0]).toBeCloseTo(s.totalMin, 3);
    expect(s.lastPassMin[3]).toBeLessThan(s.lastPassMin[2]);
    expect(s.steps[0]).toEqual({ minute: 0, index: 0, isBeforeTop: true });
    expect(s.steps.at(-1)).toEqual({ minute: s.totalMin, index: 0, isBeforeTop: false });
    expect(s.steps.filter((step) => step.index === 3).length).toBeGreaterThanOrEqual(2);
  });

  it('tells ski tours by the season where a tour can be both', () => {
    const as = (attributes: TourAttribute[]) => ({ attributes });
    expect(isSkiTour(as(['hike', 'ski']), 'winter')).toBe(true);
    expect(isSkiTour(as(['hike', 'ski']), 'summer')).toBe(false);
    expect(isSkiTour(as(['ski']), 'summer')).toBe(true);
    expect(isSkiTour(as(['hike']), 'winter')).toBe(false);
    expect(isSkiTour(as(['hut']), 'winter')).toBe(true);
  });

  it('formats durations cleanly', () => {
    expect(formatDuration(0)).toBe('0m');
    expect(formatDuration(45)).toBe('45m');
    expect(formatDuration(120)).toBe('2h');
    expect(formatDuration(155)).toBe('2h 35m');
  });
});
