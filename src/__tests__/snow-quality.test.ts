import { describe, expect, it } from 'vitest';
import {
  computeSnowQuality,
  deriveSnowQualitySeries,
  snowQualityLabel,
} from '../data/snow-quality';

describe('Snow Quality scoring & series derivation', () => {
  it('returns score 0 and No Snow when snowDepthCm < 2', () => {
    expect(
      computeSnowQuality({
        snowDepthCm: 0,
        snowAgeHours: 0,
        freshSnow24hCm: 0,
        freshSnow72hCm: 0,
        recentRainMm24h: 0,
        maxTemp24hC: -5,
      })
    ).toEqual({ score: 0, label: 'No Snow' });

    expect(
      computeSnowQuality({
        snowDepthCm: 1.9,
        snowAgeHours: 1,
        freshSnow24hCm: 1.9,
        freshSnow72hCm: 1.9,
        recentRainMm24h: 0,
        maxTemp24hC: -8,
      })
    ).toEqual({ score: 0, label: 'No Snow' });
  });

  it('scores fresh cold powder higher than aged snow', () => {
    const freshPowder = computeSnowQuality({
      snowDepthCm: 120,
      snowAgeHours: 3,
      freshSnow24hCm: 25,
      freshSnow72hCm: 35,
      recentRainMm24h: 0,
      maxTemp24hC: -6,
    });

    const settled = computeSnowQuality({
      snowDepthCm: 120,
      snowAgeHours: 48,
      freshSnow24hCm: 0,
      freshSnow72hCm: 8,
      recentRainMm24h: 0,
      maxTemp24hC: -3,
    });

    const aged = computeSnowQuality({
      snowDepthCm: 120,
      snowAgeHours: 120,
      freshSnow24hCm: 0,
      freshSnow72hCm: 0,
      recentRainMm24h: 0,
      maxTemp24hC: -2,
    });

    expect(freshPowder.score).toBeGreaterThanOrEqual(78);
    expect(freshPowder.label).toBe('Fresh Powder');
    expect(freshPowder.score).toBeGreaterThan(settled.score);
    expect(settled.score).toBeGreaterThan(aged.score);
    expect(aged.label).toBe('Aged / Crust');
  });

  it('degrades snow quality with recent rain and warm temperatures', () => {
    const coldDry = computeSnowQuality({
      snowDepthCm: 100,
      snowAgeHours: 12,
      freshSnow24hCm: 15,
      freshSnow72hCm: 20,
      recentRainMm24h: 0,
      maxTemp24hC: -4,
    });

    const rainy = computeSnowQuality({
      snowDepthCm: 100,
      snowAgeHours: 12,
      freshSnow24hCm: 15,
      freshSnow72hCm: 20,
      recentRainMm24h: 4,
      maxTemp24hC: -1,
    });

    const warm = computeSnowQuality({
      snowDepthCm: 100,
      snowAgeHours: 12,
      freshSnow24hCm: 15,
      freshSnow72hCm: 20,
      recentRainMm24h: 0,
      maxTemp24hC: 6,
    });

    expect(rainy.score).toBeLessThan(coldDry.score - 25);
    expect(warm.score).toBeLessThan(coldDry.score - 20);
    expect(rainy.score).toBeGreaterThan(0);
    expect(warm.score).toBeGreaterThan(0);
  });

  it('scales down score slightly for very thin snowpacks (< 15 cm)', () => {
    const deep = computeSnowQuality({
      snowDepthCm: 80,
      snowAgeHours: 24,
      freshSnow24hCm: 4,
      freshSnow72hCm: 4,
      recentRainMm24h: 0,
      maxTemp24hC: -4,
    });
    const thin = computeSnowQuality({
      snowDepthCm: 6,
      snowAgeHours: 24,
      freshSnow24hCm: 4,
      freshSnow72hCm: 4,
      recentRainMm24h: 0,
      maxTemp24hC: -4,
    });

    expect(thin.score).toBeLessThan(deep.score);
    expect(thin.score).toBeGreaterThan(0);
  });

  it('maps score thresholds to expected labels', () => {
    expect(snowQualityLabel(0)).toBe('No Snow');
    expect(snowQualityLabel(20)).toBe('Aged / Crust');
    expect(snowQualityLabel(45)).toBe('Settled');
    expect(snowQualityLabel(65)).toBe('Good Fresh');
    expect(snowQualityLabel(85)).toBe('Fresh Powder');
  });

  it('derives rolling 24h/72h fresh snow, snow age, and quality series accurately', () => {
    const hours = 100;
    const depth = new Float32Array(hours).fill(90);
    const snowfall = new Float32Array(hours);
    const rain = new Float32Array(hours);
    const temp = new Float32Array(hours).fill(-5);

    // Storm at hours 10..13 (4 cm/h = 16 cm total)
    snowfall[10] = 4;
    snowfall[11] = 4;
    snowfall[12] = 4;
    snowfall[13] = 4;

    // Light cumulative snowfall at hours 60..64 (0.4 cm/h * 5 = 2.0 cm in 6h)
    for (let h = 60; h <= 64; h++) {
      snowfall[h] = 0.4;
    }

    // Rain + warm spike at hour 80
    rain[80] = 5;
    temp[80] = 4;

    const series = deriveSnowQualitySeries(depth, snowfall, rain, temp);

    // Immediately after first storm (hour 13): age = 0, 24h = 16 cm, high quality
    expect(series.snowAgeHours[13]).toBe(0);
    expect(series.freshSnow24hCm[13]).toBeCloseTo(16, 4);
    expect(series.freshSnow72hCm[13]).toBeCloseTo(16, 4);
    expect(series.snowQuality[13]).toBeGreaterThanOrEqual(85);

    // 24 hours later (hour 37): age = 24, 24h = 0, 72h still includes 16 cm
    expect(series.snowAgeHours[37]).toBe(24);
    expect(series.freshSnow24hCm[37]).toBeCloseTo(0, 4);
    expect(series.freshSnow72hCm[37]).toBeCloseTo(16, 4);
    expect(series.snowQuality[37]).toBeLessThan(series.snowQuality[13]);

    // Cumulative 6h threshold reached at hour 64 -> age resets to 0
    expect(series.snowAgeHours[63]).toBeGreaterThan(0);
    expect(series.snowAgeHours[64]).toBe(0);
    expect(series.freshSnow24hCm[64]).toBeCloseTo(2.0, 4);

    // Rain + warm temperature at hour 80 degrades quality vs hour 79
    expect(series.snowQuality[80]).toBeLessThan(series.snowQuality[79] - 20);
  });
});
