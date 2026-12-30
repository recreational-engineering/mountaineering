import { describe, expect, it } from 'vitest';
import {
  CLOUD_ABOVE_RED_RGBA,
  CLOUD_CLEAR_GREEN_RGBA,
  cloudTotalToRgba,
  dangerStringToLevel,
  groundTempToRgba,
  LAYER_LEGENDS,
  LIGHTNING_RGBA,
  precipSkyToRgba,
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

  it('wind maps weak=green to strong=red', () => {
    const calm = windSpeedToRgba(2);
    const storm = windSpeedToRgba(85);
    expect(calm[1]).toBeGreaterThan(calm[0]);
    expect(storm[0]).toBeGreaterThan(storm[1]);
  });

  describe('precipitation shows the sky, rain, snow and lightning', () => {
    const dry = { mmh: 0, cloudPct: 0, snowMmh: 0, lightning: 0 };
    const at = (v: Partial<typeof dry>) => precipSkyToRgba({ ...dry, ...v });
    const purple = ([r, g, b]: number[]) => r > g + 60 && b > g + 60;
    const hex = (c: number[]) => `#${c.slice(0, 3).map((v) => v.toString(16).padStart(2, '0')).join('')}`;

    it('is green under sun and orange under cloud', () => {
      const [r, g, b] = at({ cloudPct: 10 });
      expect(g).toBeGreaterThan(Math.max(r, b) + 60);
      const [cr, cg, cb] = at({ cloudPct: 95 });
      expect(cr).toBeGreaterThan(cg + 60);
      expect(cg).toBeGreaterThan(cb + 60);
      expect(at({ cloudPct: 95, lightning: 1 })).toEqual(at({ cloudPct: 95 }));
    });

    it('is red in rain and blue in snow, darker with every step of water per hour', () => {
      for (const snowing of [false, true]) {
        const steps = [0.1, 1, 2.5, 5, 10, 20].map((mmh) =>
          at({ mmh, snowMmh: snowing ? mmh : 0, cloudPct: 100 })
        );
        steps.forEach((c, i) => {
          const [main, other] = snowing ? [c[2], c[0]] : [c[0], c[2]];
          expect(main).toBeGreaterThan(other + 50);
          if (i > 0) expect(c[0] + c[1] + c[2]).toBeLessThan(steps[i - 1][0] + steps[i - 1][1] + steps[i - 1][2]);
        });
      }
    });

    it('is purple only where lightning can occur together with rain or snow', () => {
      expect(at({ mmh: 3, cloudPct: 90, lightning: 1 })).toEqual(LIGHTNING_RGBA);
      expect(at({ mmh: 3, snowMmh: 3, cloudPct: 90, lightning: 1 })).toEqual(LIGHTNING_RGBA);
      for (const mmh of [0, 0.02, 0.05, 0.08, 0.1, 0.5, 2, 6, 25]) {
        for (let share = 0; share <= 1; share += 0.05) {
          for (const cloudPct of [0, 50, 100]) {
            const c = at({ mmh, snowMmh: mmh * share, cloudPct, lightning: 0.4 });
            expect(purple(c), `${mmh} mm/h, snow ${share}, cloud ${cloudPct}: ${c}`).toBe(false);
          }
        }
      }
    });

    it('draws nothing without a value, never a clear sky', () => {
      expect(at({ mmh: NaN })[3]).toBe(0);
      expect(at({ cloudPct: NaN })[3]).toBe(0);
      expect(at({ mmh: 2, cloudPct: NaN, snowMmh: NaN, lightning: NaN })[3]).toBeGreaterThan(200);
    });

    it('has a legend made of the colors on the map', () => {
      const css = LAYER_LEGENDS.precip.gradientCss;
      const drawn = [
        at({}),
        at({ cloudPct: 100 }),
        at({ mmh: 0.1 }),
        at({ mmh: 20 }),
        at({ mmh: 0.1, snowMmh: 0.1 }),
        at({ mmh: 20, snowMmh: 20 }),
        at({ mmh: 1, lightning: 1 }),
      ];
      for (const c of drawn) expect(css).toContain(hex(c));
      expect(LAYER_LEGENDS.precip.segments!.map((s) => s.label)).toEqual(['Sun', 'Cloud', 'Rain', 'Snow', 'Lightning']);
    });
  });

  it('cloud ground colors are equally strong and easy to tell apart', () => {
    expect(cloudTotalToRgba(0)[3]).toBe(0);
    expect(cloudTotalToRgba(100)[3]).toBeGreaterThan(200);
    const [r, g, b, a] = CLOUD_ABOVE_RED_RGBA;
    expect(r).toBeGreaterThan(Math.max(g, b) + 150);
    expect(CLOUD_CLEAR_GREEN_RGBA[1]).toBeGreaterThan(CLOUD_CLEAR_GREEN_RGBA[0] + 150);
    expect(a).toBe(CLOUD_CLEAR_GREEN_RGBA[3]);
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
