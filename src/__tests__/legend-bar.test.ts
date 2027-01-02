import { describe, expect, it } from 'vitest';
import { CLOUD_ABOVE_RED_HEX, CLOUD_CLEAR_GREEN_HEX } from '../config/scales';
import type { LayerId } from '../types';
import { buildLegendMarkup, isWithoutTime } from '../ui/bottom-bar';

describe('buildLegendMarkup (global colorscales & unified cloud legend)', () => {
  it('renders fixed global labels with no localized viewport range text for every layer', () => {
    const allLayers: LayerId[] = [
      'sun',
      'cloud',
      'wind',
      'temp',
      'precip',
      'avalanche-detail',
      'avalanche-official',
      'slope',
      'snow-height',
      'snow-quality',
      'new-snow-24',
      'new-snow-72',
      'zones',
      'satellite-snow',
    ];

    for (const id of allLayers) {
      const html = buildLegendMarkup([id]);
      expect(html).toContain(`id="legend-${id}"`);
      expect(html).not.toContain('View:');
    }

    expect(buildLegendMarkup(['wind'])).toContain('100+ km/h');
    expect(buildLegendMarkup(['temp'])).toContain('-30°C');
    expect(buildLegendMarkup(['temp'])).toContain('+30°C');
    expect(buildLegendMarkup(['slope'])).toContain('55°+');
    expect(buildLegendMarkup(['snow-height'])).toContain('320+ cm');
    expect(buildLegendMarkup(['snow-quality'])).toContain('100 Fresh');
  });

  it('renders a single unified cloud legend with Green (No cloud above), Red (Cloud above) and Grey (3D < 4 km)', () => {
    const html = buildLegendMarkup(['cloud']);
    expect(html).toContain('Cloud Cover');
    expect(html).toContain('colorbar-cloud-modes');
    expect(html).toContain(CLOUD_CLEAR_GREEN_HEX);
    expect(html).toContain(CLOUD_ABOVE_RED_HEX);
    expect(html).toContain('No cloud above');
    expect(html).toContain('3D &lt; 4 km');
    expect(html).toContain('<span>Cloud above</span>');
    expect(html).not.toContain('4000 m</span>');
    expect(html).not.toContain('Pin');
    expect(html).not.toContain('View:');
  });

  it('retains the SLABS safety notice for avalanche-detail', () => {
    const html = buildLegendMarkup(['avalanche-detail']);
    expect(html).toContain('Green ≠ safe');
    expect(html).not.toContain('View:');
  });

  it('says from when the newest satellite image is', () => {
    expect(buildLegendMarkup(['satellite-snow'], {}, { 'satellite-snow': 'Newest image Mon 28 Dec' })).toContain(
      'Newest image Mon 28 Dec'
    );
  });

  it('needs no time only while every overlay stays the same over time', () => {
    for (const id of ['satellite-snow', 'slope', 'zones'] as LayerId[]) expect(isWithoutTime([id])).toBe(true);
    for (const layers of [[], ['temp'], ['sun'], ['satellite-snow', 'temp']] as LayerId[][]) expect(isWithoutTime(layers)).toBe(false);
  });

  it('shows a legend for every active overlay, not just the first two', () => {
    const html = buildLegendMarkup(['wind', 'temp', 'precip', 'slope']);
    for (const id of ['wind', 'temp', 'precip', 'slope']) expect(html).toContain(`id="legend-${id}"`);
  });
});
