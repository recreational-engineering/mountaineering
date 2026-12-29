import { describe, expect, it } from 'vitest';
import {
  cloudPinOffsetToRgba,
  cloudTotalToRgba,
  dangerStringToLevel,
  groundTempToRgba,
  precipitationToRgba,
  slabsExposureToRgba,
  slopeAngleToRgba,
  snowHeightToRgba,
  snowQualityToRgba,
  windSpeedToRgba,
} from '../config/scales';

describe('Spec color scales & thresholds', () => {
  it('slope angle maps flat=green to steep=red', () => {
    const flat = slopeAngleToRgba(0);
    const steep = slopeAngleToRgba(50);
    expect(flat[1]).toBeGreaterThan(flat[0]); // green dominant
    expect(steep[0]).toBeGreaterThan(steep[1]); // red dominant
    expect(steep[3]).toBeGreaterThan(flat[3]);
  });

  it('snow height maps none=red to deep=green', () => {
    const none = snowHeightToRgba(0);
    const deep = snowHeightToRgba(250);
    expect(none[0]).toBeGreaterThan(none[1]); // red dominant
    expect(deep[1]).toBeGreaterThan(deep[0]); // green dominant
  });

  it('snow quality maps oldest=red to freshest=green', () => {
    const old = snowQualityToRgba(5);
    const fresh = snowQualityToRgba(95);
    expect(old[0]).toBeGreaterThan(old[1]);
    expect(fresh[1]).toBeGreaterThan(fresh[0]);
  });

  it('ground temp maps cold=blue to hot=red', () => {
    const cold = groundTempToRgba(-15);
    const hot = groundTempToRgba(28);
    expect(cold[2]).toBeGreaterThan(cold[0]);
    expect(hot[0]).toBeGreaterThan(hot[2]);
  });

  it('wind and precipitation map weak/none=green to strong=red', () => {
    const calm = windSpeedToRgba(2);
    const storm = windSpeedToRgba(85);
    expect(calm[1]).toBeGreaterThan(calm[0]);
    expect(storm[0]).toBeGreaterThan(storm[1]);

    const dry = precipitationToRgba(0);
    const heavy = precipitationToRgba(12);
    expect(dry[1]).toBeGreaterThan(dry[0]);
    expect(heavy[0]).toBeGreaterThan(heavy[1]);
  });

  it('cloud cover pin-relative mode uses green below & red above, darker closer to pin height', () => {
    expect(cloudTotalToRgba(0)[3]).toBe(0);
    expect(cloudTotalToRgba(100)[3]).toBeGreaterThan(200);

    // Below pin height -> green
    const nearBelow = cloudPinOffsetToRgba(-100, 80);
    const farBelow = cloudPinOffsetToRgba(-2000, 80);
    expect(nearBelow[1]).toBeGreaterThan(nearBelow[0]);
    expect(farBelow[1]).toBeGreaterThan(farBelow[0]);
    // Darker closer to pin height => lower luminance for nearBelow than farBelow
    expect(nearBelow[0] + nearBelow[1] + nearBelow[2]).toBeLessThan(
      farBelow[0] + farBelow[1] + farBelow[2]
    );

    // Above pin height -> red
    const nearAbove = cloudPinOffsetToRgba(100, 80);
    const farAbove = cloudPinOffsetToRgba(2000, 80);
    expect(nearAbove[0]).toBeGreaterThan(nearAbove[1]);
    expect(farAbove[0]).toBeGreaterThan(farAbove[1]);
    expect(nearAbove[0] + nearAbove[1] + nearAbove[2]).toBeLessThan(
      farAbove[0] + farAbove[1] + farAbove[2]
    );
  });

  it('SLABS exposure keeps low-angle terrain transparent and DL5 uniform red (no green)', () => {
    expect(slabsExposureToRgba(0.5, 22, 3, true, 1)[3]).toBe(0);
    expect(slabsExposureToRgba(0.5, 35, 3, false, 1)[3]).toBe(0);
    const dl5 = slabsExposureToRgba(0.05, 28, 5, true, 1);
    expect(dl5[0]).toBeGreaterThan(150);
    expect(dl5[1]).toBeLessThan(50); // no green at DL5
    const masked = slabsExposureToRgba(0.8, 38, 3, true, 0);
    expect(masked[3]).toBe(0);
  });

  it('maps EAWS danger strings to 0..5', () => {
    expect(dangerStringToLevel('low')).toBe(1);
    expect(dangerStringToLevel('moderate')).toBe(2);
    expect(dangerStringToLevel('considerable')).toBe(3);
    expect(dangerStringToLevel('high')).toBe(4);
    expect(dangerStringToLevel('very_high')).toBe(5);
    expect(dangerStringToLevel('unknown')).toBe(0);
  });
});
