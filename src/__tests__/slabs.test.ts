import { describe, expect, it } from 'vitest';
import { slabsExposureToRgba } from '../config/scales';
import { aspectsToBitmask } from '../data/avalanche';
import {
  aspectInMask,
  blendRegionsAtPoint,
  computeAvalancheWarningFlags,
  computeDce,
  computeSlabs1LR,
  computeSnowlineMask,
  evaluateSlabsPoint,
} from '../data/slabs';
import type { DemSample, SlabsRegionSummary, WeatherPointSample } from '../types';

function makeDem(overrides: Partial<DemSample> = {}): DemSample {
  return {
    lng: 11.4,
    lat: 47.2,
    elevation: 2400,
    slopeDeg: 35,
    aspectDeg: 0,
    aspectCardinal: 'N',
    ...overrides,
  };
}

function makeWeather(overrides: Partial<WeatherPointSample> = {}): WeatherPointSample {
  return {
    time: '2026-12-28T12:00',
    snowDepthCm: 80,
    snowfallCm: 0,
    cloudTotal: 20,
    cloudLow: 10,
    cloudMid: 10,
    cloudHigh: 0,
    cloudAltitudeM: null,
    cloudOffsetFromPinM: null,
    windSpeedKmh: 15,
    windGustsKmh: 25,
    windDirectionDeg: 270,
    temperatureC: -5,
    groundTempC: -6,
    precipMm: 0,
    rainMm: 0,
    freezingLevelM: 1500,
    snowQuality: 70,
    snowAgeHours: 24,
    freshSnow24hCm: 5,
    freshSnow72hCm: 15,
    snowQualityLabel: 'Good',
    source: 'point',
    ...overrides,
  };
}

describe('SLABS / SLABS-1LR Avalanche Risk Detail model', () => {
  it('enforces strict monotonicity across danger levels 1 -> 2 -> 3 -> 4 (inside and outside core zone)', () => {
    const insideCore = [1, 2, 3, 4].map((dl) =>
      computeSlabs1LR({
        msa40Deg: 35,
        elevationM: 2400,
        dangerLevel: dl,
        dceM: 200,
        aof: 1.0,
      })
    );

    for (let i = 0; i < insideCore.length - 1; i++) {
      expect(insideCore[i + 1].relativeRisk).toBeGreaterThan(insideCore[i].relativeRisk);
      expect(insideCore[i + 1].exposureScore).toBeGreaterThan(insideCore[i].exposureScore);
      expect(insideCore[i + 1].effectiveDL).toBeGreaterThan(insideCore[i].effectiveDL);
    }

    const outsideCore = [1, 2, 3, 4].map((dl) =>
      computeSlabs1LR({
        msa40Deg: 35,
        elevationM: 1500,
        dangerLevel: dl,
        dceM: -500,
        aof: 0.0,
      })
    );

    for (let i = 0; i < outsideCore.length - 1; i++) {
      expect(outsideCore[i + 1].relativeRisk).toBeGreaterThan(outsideCore[i].relativeRisk);
      expect(outsideCore[i + 1].exposureScore).toBeGreaterThan(outsideCore[i].exposureScore);
    }
  });

  it('applies One-Level-Rule (1LR) reduction outside core zone', () => {
    const inside = computeSlabs1LR({
      msa40Deg: 36,
      elevationM: 2400,
      dangerLevel: 3,
      dceM: 200,
      aof: 1.0,
    });
    const outsideElev = computeSlabs1LR({
      msa40Deg: 36,
      elevationM: 1400,
      dangerLevel: 3,
      dceM: -600,
      aof: 1.0,
    });
    const outsideAspect = computeSlabs1LR({
      msa40Deg: 36,
      elevationM: 2400,
      dangerLevel: 3,
      dceM: 200,
      aof: 0.0,
    });

    expect(inside.effectiveDL).toBeCloseTo(3.0, 2);
    expect(outsideElev.effectiveDL).toBeCloseTo(2.0, 2);
    expect(outsideAspect.effectiveDL).toBeCloseTo(2.0, 2);
    expect(outsideElev.exposureScore).toBeLessThan(inside.exposureScore);
    expect(outsideAspect.exposureScore).toBeLessThan(inside.exposureScore);
  });

  it('shows uniform extreme hazard at danger level 5 with no green', () => {
    const res = computeSlabs1LR({
      msa40Deg: 28,
      elevationM: 1800,
      dangerLevel: 5,
      dceM: -400,
      aof: 0,
    });

    expect(res.tier).toBe('extreme');
    expect(res.exposureScore).toBe(1);
    expect(res.effectiveDL).toBe(5);

    const [r, g, b, a] = slabsExposureToRgba(res.exposureScore, 28, 5, true, 1);
    expect(a).toBeGreaterThan(200);
    expect(r).toBeGreaterThan(150);
    expect(g).toBeLessThan(50);
    expect(b).toBeLessThan(50);
  });

  it('keeps low-angle terrain (MSA40 < 26°) transparent', () => {
    expect(slabsExposureToRgba(0.8, 20, 3, true, 1)[3]).toBe(0);
    expect(slabsExposureToRgba(0.8, 25.5, 4, true, 1)[3]).toBe(0);
    expect(slabsExposureToRgba(0.8, 32, 3, true, 1)[3]).toBeGreaterThan(150);
    expect(slabsExposureToRgba(0.8, 35, 3, false, 1)[3]).toBe(0);
  });

  it('computes DCE correctly for above, below, and unbounded elevations', () => {
    expect(computeDce(2400, 2000, 'above')).toBe(400);
    expect(computeDce(1700, 2000, 'above')).toBe(-300);
    expect(computeDce(1700, 2000, 'below')).toBe(300);
    expect(computeDce(2400, 2000, 'below')).toBe(-400);
    expect(computeDce(2400, null, 'above')).toBe(0);
    expect(computeDce(2400, 2000, 'all')).toBe(0);
  });

  it('matches 8-sector aspect bitmask correctly', () => {
    const northMask = aspectsToBitmask(['NW', 'N', 'NE']);
    expect(aspectInMask(0, northMask)).toBe(1);
    expect(aspectInMask(40, northMask)).toBe(1);
    expect(aspectInMask(320, northMask)).toBe(1);
    expect(aspectInMask(180, northMask)).toBe(0);
    expect(aspectInMask(90, northMask)).toBe(0);
  });

  it('applies conservative N-aspect snowline mask', () => {
    // Disabled -> always 1
    expect(computeSnowlineMask(0, 180, false)).toBe(1);
    expect(computeSnowlineMask(null, 0, true)).toBe(1);

    // North sector (0°, 45°, 315°): < 2 cm -> 0, >= 15 cm -> 1
    expect(computeSnowlineMask(1.5, 0, true)).toBe(0);
    expect(computeSnowlineMask(15, 0, true)).toBe(1);
    expect(computeSnowlineMask(10, 10, true)).toBeGreaterThan(0.5);

    // South sector (180°): < 5 cm -> 0, >= 30 cm -> 1
    expect(computeSnowlineMask(4, 180, true)).toBe(0);
    expect(computeSnowlineMask(30, 180, true)).toBe(1);

    // At 10 cm snow depth, N-aspect is more conservative (higher mask factor) than S-aspect
    expect(computeSnowlineMask(10, 0, true)).toBeGreaterThan(computeSnowlineMask(10, 180, true));
  });

  it('computes fresh snow, leeward wind loading, rain-on-snow, and wet-snow warning flags', () => {
    // Wind from West (270°) -> downwind is East (90°). East-facing slope (90°) is leeward!
    const leewardDem = makeDem({ aspectDeg: 90, aspectCardinal: 'E', elevation: 2000 });
    const windwardDem = makeDem({ aspectDeg: 270, aspectCardinal: 'W', elevation: 2000 });

    const stormWeather = makeWeather({
      freshSnow24hCm: 35,
      windSpeedKmh: 45,
      windGustsKmh: 65,
      windDirectionDeg: 270,
      rainMm: 2.0,
      snowDepthCm: 60,
      temperatureC: 2.5,
      freezingLevelM: 2400,
    });

    const leeFlags = computeAvalancheWarningFlags(stormWeather, leewardDem, null);
    const leeCodes = leeFlags.map((f) => f.code);
    expect(leeCodes).toContain('fresh_snow');
    expect(leeCodes).toContain('wind_loading');
    expect(leeCodes).toContain('rain_on_snow');
    expect(leeCodes).toContain('wet_snow');
    expect(leeFlags.find((f) => f.code === 'fresh_snow')?.severity).toBe('high');

    const windwardFlags = computeAvalancheWarningFlags(stormWeather, windwardDem, null);
    expect(windwardFlags.map((f) => f.code)).not.toContain('wind_loading');
  });

  it('blends avalanche danger smoothly across adjacent micro-region borders', () => {
    const regionA: SlabsRegionSummary = {
      id: 'REG-A',
      regionName: 'West Region',
      bbox: [10.0, 46.0, 11.0, 47.0],
      centroid: [10.5, 46.5],
      rings: [
        [
          [10.0, 46.0],
          [11.0, 46.0],
          [11.0, 47.0],
          [10.0, 47.0],
          [10.0, 46.0],
        ],
      ],
      numericDL: 2,
      amLevel: 2,
      pmLevel: 2.5,
      criticalElevationM: 2000,
      elevationDirection: 'above',
      criticalAspectsMask: aspectsToBitmask(['N', 'NE']),
    };

    const regionB: SlabsRegionSummary = {
      id: 'REG-B',
      regionName: 'East Region',
      bbox: [11.0, 46.0, 12.0, 47.0],
      centroid: [11.5, 46.5],
      rings: [
        [
          [11.0, 46.0],
          [12.0, 46.0],
          [12.0, 47.0],
          [11.0, 47.0],
          [11.0, 46.0],
        ],
      ],
      numericDL: 4,
      amLevel: 4,
      pmLevel: 4,
      criticalElevationM: 1800,
      elevationDirection: 'above',
      criticalAspectsMask: aspectsToBitmask(['N', 'NE', 'E', 'NW']),
    };

    const regions = [regionA, regionB];

    const deepA = blendRegionsAtPoint(regions, 10.5, 46.5, 'am');
    const nearA = blendRegionsAtPoint(regions, 10.99, 46.5, 'am');
    const onBorder = blendRegionsAtPoint(regions, 11.0, 46.5, 'am');
    const nearB = blendRegionsAtPoint(regions, 11.01, 46.5, 'am');
    const deepB = blendRegionsAtPoint(regions, 11.5, 46.5, 'am');
    const outside = blendRegionsAtPoint(regions, 9.0, 46.5, 'am');

    expect(deepA?.dangerLevel).toBeCloseTo(2.0, 2);
    expect(deepB?.dangerLevel).toBeCloseTo(4.0, 2);
    expect(onBorder?.dangerLevel).toBeCloseTo(3.0, 2);
    expect(nearA!.dangerLevel).toBeGreaterThan(2.0);
    expect(nearA!.dangerLevel).toBeLessThan(3.0);
    expect(nearB!.dangerLevel).toBeGreaterThan(3.0);
    expect(nearB!.dangerLevel).toBeLessThan(4.0);
    expect(outside).toBeNull();

    // Respects PM period
    const deepAPm = blendRegionsAtPoint(regions, 10.5, 46.5, 'pm');
    expect(deepAPm?.dangerLevel).toBeCloseTo(2.5, 2);
  });

  it('evaluates full white-box SlabsBreakdown for available and unavailable bulletins', () => {
    const dem = makeDem({ elevation: 2300, slopeDeg: 36, aspectDeg: 10, aspectCardinal: 'N' });
    const unavailable = evaluateSlabsPoint({ dem, bulletin: null });
    expect(unavailable.available).toBe(false);
    expect(unavailable.tier).toBe('unavailable');

    const available = evaluateSlabsPoint({
      dem,
      bulletin: {
        regionId: 'AT-07-01',
        regionGroup: 'AT-07',
        regionName: 'Allgäu Alps',
        maxLevel: 3,
        numericDL: 3,
        amLevel: 3,
        pmLevel: 3,
        criticalElevationM: 2000,
        elevationDirection: 'above',
        dangerLabel: '3 · Considerable',
        fillColor: '#FF9900',
        ratings: [],
        problems: [],
        criticalAspects: ['NW', 'N', 'NE'],
        providerName: 'Euregio',
        providerUrl: 'https://avalanche.report/',
      },
      weather: makeWeather({ snowDepthCm: 100 }),
      snowlineMaskEnabled: true,
    });

    expect(available.available).toBe(true);
    expect(available.dceM).toBe(300);
    expect(available.aof).toBe(1);
    expect(available.effectiveDL).toBe(3);
    expect(available.tier).toBe('high');
    expect(available.providerUrl).toBe('https://avalanche.report/');
  });
});
