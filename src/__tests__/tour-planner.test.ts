import { describe, expect, it } from 'vitest';
import { computeTourStats, formatDuration } from '../tour/planner';
import type { TourProfilePoint, TourWaypoint } from '../types';

describe('Tour planner calculations', () => {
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
    expect(stats.estimatedMinutes).toBeGreaterThan(150);
  });

  it('formats durations cleanly', () => {
    expect(formatDuration(0)).toBe('0m');
    expect(formatDuration(45)).toBe('45m');
    expect(formatDuration(120)).toBe('2h');
    expect(formatDuration(155)).toBe('2h 35m');
  });
});
