import { describe, expect, it } from 'vitest';
import { CLOUD_CLEAR_GREEN_HEX, CLOUD_HIGH_RED_HEX } from '../config/scales';
import type { LayerId } from '../types';
import { buildLegendMarkup } from '../ui/bottom-bar';

describe('buildLegendMarkup (global colorscales & unified cloud legend)', () => {
  it('renders fixed global labels with no localized viewport range text for every layer', () => {
    const allLayers: LayerId[] = [
      'cloud',
      'wind',
      'temp',
      'precip',
      'avalanche-detail',
      'avalanche-official',
      'slope',
      'snow-height',
      'snow-quality',
    ];

    for (const id of allLayers) {
      const html = buildLegendMarkup([id]);
      expect(html).toContain(`id="legend-${id}"`);
      expect(html).not.toContain('View:');
    }

    expect(buildLegendMarkup(['wind'])).toContain('100+ km/h');
    expect(buildLegendMarkup(['temp'])).toContain('-20°C');
    expect(buildLegendMarkup(['temp'])).toContain('+30°C');
    expect(buildLegendMarkup(['slope'])).toContain('55°+');
    expect(buildLegendMarkup(['snow-height'])).toContain('320+ cm');
    expect(buildLegendMarkup(['snow-quality'])).toContain('100 Fresh');
  });

  it('renders a single unified cloud legend with Green (No cloud above), Grey (3D < 4 km), and Red (> 4000 m)', () => {
    const html = buildLegendMarkup(['cloud']);
    expect(html).toContain('Cloud Cover');
    expect(html).toContain('colorbar-cloud-modes');
    expect(html).toContain(CLOUD_CLEAR_GREEN_HEX);
    expect(html).toContain(CLOUD_HIGH_RED_HEX);
    expect(html).toContain('No cloud above');
    expect(html).toContain('3D &lt; 4 km');
    expect(html).toContain('&gt; 4000 m');
    expect(html).not.toContain('Pin');
    expect(html).not.toContain('View:');
  });

  it('retains the SLABS safety notice for avalanche-detail', () => {
    const html = buildLegendMarkup(['avalanche-detail']);
    expect(html).toContain('green ≠ safe');
    expect(html).not.toContain('View:');
  });
});
