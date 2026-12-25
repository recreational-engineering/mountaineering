import { describe, expect, it } from 'vitest';
import {
  cloudCoverToRgba,
  dangerStringToLevel,
  slopeAngleToRgba,
  snowHeightToRgba,
  windSpeedToRgba,
} from '../config/scales';

describe('Color scales & thresholds', () => {
  it('keeps slope angles <30° transparent and colors Alpine bands correctly', () => {
    expect(slopeAngleToRgba(0)[3]).toBe(0);
    expect(slopeAngleToRgba(29.9)[3]).toBe(0);
    expect(slopeAngleToRgba(30)).toEqual([253, 224, 71, 210]);
    expect(slopeAngleToRgba(35)).toEqual([251, 146, 60, 220]);
    expect(slopeAngleToRgba(40)).toEqual([239, 68, 68, 230]);
    expect(slopeAngleToRgba(45)).toEqual([147, 51, 234, 235]);
    expect(slopeAngleToRgba(70)).toEqual([147, 51, 234, 235]);
  });

  it('maps EAWS CAAML danger level strings to numeric levels 0..5', () => {
    expect(dangerStringToLevel('low')).toBe(1);
    expect(dangerStringToLevel('moderate')).toBe(2);
    expect(dangerStringToLevel('considerable')).toBe(3);
    expect(dangerStringToLevel('high')).toBe(4);
    expect(dangerStringToLevel('very_high')).toBe(5);
    expect(dangerStringToLevel('unknown')).toBe(0);
  });

  it('clamps snow, cloud, and wind ramps cleanly', () => {
    expect(snowHeightToRgba(0)[3]).toBe(0);
    expect(snowHeightToRgba(500)[3]).toBeGreaterThan(200);
    expect(cloudCoverToRgba(-10)[3]).toBe(0);
    expect(cloudCoverToRgba(120)[3]).toBe(225);
    expect(windSpeedToRgba(0)[3]).toBeLessThan(windSpeedToRgba(80)[3]);
  });
});
