import { describe, expect, it } from 'vitest';
import type { PointInspection } from '../types';
import {
  buildCompactInspectorHtml,
  buildExpandedInspectorHtml,
  buildInspectorMarkup,
} from '../ui/inspector-card';

function createSampleInspection(overrides: Partial<PointInspection> = {}): PointInspection {
  return {
    placeName: 'Zugspitze',
    category: 'peak',
    weatherLoading: false,
    dem: {
      lng: 10.985,
      lat: 47.421,
      elevation: 2962,
      slopeDeg: 36.4,
      aspectDeg: 350,
      aspectCardinal: 'N',
    },
    weather: {
      time: '2026-12-30T12:00',
      snowDepthCm: 145,
      snowfallCm: 4,
      cloudTotal: 35,
      cloudLow: 10,
      cloudMid: 20,
      cloudHigh: 5,
      cloudAltitudeM: 3200,
      cloudOffsetFromPinM: 238,
      windSpeedKmh: 28,
      windGustsKmh: 46,
      windDirectionDeg: 270,
      temperatureC: -7.5,
      precipMm: 0.4,
      rainMm: 0,
      freezingLevelM: 1850,
      snowQuality: 82,
      snowAgeHours: 14,
      freshSnow24hCm: 12,
      freshSnow72hCm: 28,
      snowQualityLabel: 'Fresh Powder',
      source: 'point',
    },
    avalanche: {
      regionId: 'DE-BY-123',
      regionGroup: 'DE-BY',
      regionName: 'Werdenfelser Land',
      maxLevel: 3,
      numericDL: 3.0,
      criticalElevationM: 2000,
      elevationDirection: 'above',
      dangerLabel: '3 - Considerable',
      fillColor: '#ff9900',
      ratings: [
        {
          level: 3,
          numericLevel: 3,
          label: 'Considerable',
          mainValue: 'considerable',
          lowerBound: '2000',
          validTimePeriod: 'all_day',
        },
      ],
      problems: [
        {
          problemType: 'wind_slab',
          label: 'Wind slab',
          aspects: ['N', 'NE', 'E'],
        },
      ],
      criticalAspects: ['N', 'NE', 'E'],
      highlights: 'Fresh wind slabs near ridges.',
      providerName: 'LWD Bayern',
      providerUrl: 'https://lawinenwarndienst.bayern.de/',
      bulletinDate: '2026-12-30',
    },
    slabs: {
      available: true,
      msa40Deg: 38.2,
      localSlopeDeg: 36.4,
      aspectDeg: 350,
      aspectCardinal: 'N',
      elevationM: 2962,
      dangerLevel: 3,
      effectiveDL: 3.0,
      criticalElevationM: 2000,
      elevationDirection: 'above',
      dceM: 962,
      aof: 1,
      relativeRisk: 0.72,
      exposureScore: 0.68,
      tier: 'high',
      snowlineMaskFactor: 1,
      snowDepthCm: 145,
      warningFlags: [
        {
          code: 'wind_loading',
          label: 'Wind loading',
          detail: 'Strong W winds drifting snow onto leeward aspects.',
          severity: 'high',
        },
      ],
      demResolutionM: 22.4,
      regionId: 'DE-BY-123',
      regionName: 'Werdenfelser Land',
      providerName: 'LWD Bayern',
      providerUrl: 'https://lawinenwarndienst.bayern.de/',
      problems: [],
      bulletinDate: '2026-12-30',
      validPeriod: 'pm',
    },
    ...overrides,
  };
}

describe('InspectorCard markup builders', () => {
  it('renders compact collapsed summary by default without full drawer sections', () => {
    const data = createSampleInspection();
    const html = buildInspectorMarkup(data, 'winter', false, false);

    expect(html).toContain('id="point-inspector"');
    expect(html).toContain('data-expanded="false"');
    expect(html).toContain('class="glass-card inspector-compact"');
    expect(html).toContain('id="inspector-expand-btn"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('id="inspector-fav-btn"');
    expect(html).toContain('id="inspector-close-btn"');
    expect(html).toContain('Zugspitze');
    expect(html).toContain('2962 m');
    expect(html).not.toContain('id="inspector-collapse-btn"');
    expect(html).not.toContain('SLABS-1LR Exposure Aid');
    expect(html).not.toContain('metrics-grid');
    expect(html).not.toContain('Official Bulletin');
  });

  it('shows only name, altitude and the active overlay while collapsed', () => {
    const wind = { id: 'wind' as const, text: '34 km/h W', color: 'rgb(1, 2, 3)', isKnown: true };
    const text = buildInspectorMarkup(createSampleInspection(), 'winter', false, false, [wind])
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    expect(text).toBe('Zugspitze 2962 m Wind 34 km/h W');
  });

  it('renders full expanded drawer with collapse button, SLABS breakdown, safety notice, and official bulletin link', () => {
    const data = createSampleInspection();
    const html = buildInspectorMarkup(data, 'winter', true, false);

    expect(html).toContain('data-expanded="true"');
    expect(html).toContain('class="glass-card drawer-panel"');
    expect(html).toContain('id="inspector-collapse-btn"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('id="inspector-close-btn"');
    expect(html).not.toContain('id="inspector-expand-btn"');
    expect(html).toContain('metrics-grid');
    expect(html).toContain('Ground temp');
    expect(html).toContain('-7.5 °C');
    expect(html).toContain('SLABS-1LR Exposure Aid');
    expect(html).toContain('never "safe"');
    expect(html).toContain('Official Bulletin');
    expect(html).toContain('href="https://lawinenwarndienst.bayern.de/"');
  });

  it('omits winter-only avalanche badges and sections in summer mode', () => {
    const data = createSampleInspection();
    const compact = buildCompactInspectorHtml(data, true);
    const expanded = buildExpandedInspectorHtml(data, 'summer', true);

    expect(compact).toContain('disabled');
    expect(compact).toContain('aria-label="Saved in favorites"');

    expect(expanded).not.toContain('SLABS-1LR Exposure Aid');
    expect(expanded).not.toContain('Official Bulletin');
    expect(expanded).not.toContain('Snow height');
    expect(expanded).toContain('aria-label="Saved in favorites"');
  });

  it('escapes HTML in placeName and rejects non-HTTP providerUrl', () => {
    const xssData = createSampleInspection({
      placeName: '<img src=x onerror="alert(1)">Peak',
      avalanche: {
        ...createSampleInspection().avalanche!,
        providerUrl: 'javascript:alert(1)',
      },
      slabs: {
        ...createSampleInspection().slabs!,
        providerUrl: 'javascript:alert(2)',
      },
    });

    const compact = buildCompactInspectorHtml(xssData, false);
    const expanded = buildExpandedInspectorHtml(xssData, 'winter', false);

    expect(compact).not.toContain('<img src=x');
    expect(compact).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;Peak');

    expect(expanded).not.toContain('<img src=x');
    expect(expanded).not.toContain('javascript:');
    expect(expanded).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;Peak');
  });
});
