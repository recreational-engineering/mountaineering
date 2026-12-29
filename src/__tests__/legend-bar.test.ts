import { describe, expect, it } from 'vitest';
import { CLOUD_PIN_NO_CLOUD_HEX } from '../config/scales';
import type { LayerId } from '../types';
import { buildLegendMarkup } from '../ui/bottom-bar';

describe('buildLegendMarkup (global colorscales & pin-cloud discrete blue entry)', () => {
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
      const html = buildLegendMarkup([id], null);
      expect(html).toContain(`id="legend-${id}"`);
      expect(html).not.toContain('View:');
    }

    expect(buildLegendMarkup(['wind'], null)).toContain('100+ km/h');
    expect(buildLegendMarkup(['temp'], null)).toContain('-20°C');
    expect(buildLegendMarkup(['temp'], null)).toContain('+30°C');
    expect(buildLegendMarkup(['slope'], null)).toContain('55°+');
    expect(buildLegendMarkup(['snow-height'], null)).toContain('320+ cm');
    expect(buildLegendMarkup(['snow-quality'], null)).toContain('100 Fresh');
  });

  it('renders a separate blue No cloud entry before the green-orange-red gradient when a pin is placed', () => {
    const html = buildLegendMarkup(['cloud'], 2400);
    expect(html).toContain('Clouds vs Pin (2400 m)');
    expect(html).toContain('colorbar-discrete-swatch');
    expect(html).toContain(CLOUD_PIN_NO_CLOUD_HEX);
    expect(html).toContain('No cloud');
    expect(html).toContain('-2000 m');
    expect(html).toContain('Pin (0 m)');
    expect(html).toContain('+2000 m');
    // Discrete blue entry appears at the lowest (left) end before the gradient
    expect(html.indexOf('No cloud')).toBeLessThan(html.indexOf('-2000 m'));
    expect(html).not.toContain('View:');
  });

  it('retains the SLABS safety notice for avalanche-detail', () => {
    const html = buildLegendMarkup(['avalanche-detail'], null);
    expect(html).toContain('green ≠ safe');
    expect(html).not.toContain('View:');
  });
});
