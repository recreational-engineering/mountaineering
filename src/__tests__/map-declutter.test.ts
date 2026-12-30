import { describe, expect, it } from 'vitest';
import indexHtml from '../../index.html?raw';
import { DEFAULT_SETTINGS } from '../data/storage';
import layoutCss from '../styles/layout.css?raw';

describe('map stays free of extras until they are asked for', () => {
  it('hides the scale by default', () => {
    expect(DEFAULT_SETTINGS.showScale).toBe(false);
    expect(layoutCss).toContain('.map-stage:not(.show-scale) .legend-bar-mount');
  });

  it('keeps the legend on screen while the layer menu is open', () => {
    const hidden = layoutCss.match(/[^{}]*\{\s*display: none;/g) ?? [];
    const legendRules = hidden.filter((rule) => rule.includes('.legend-bar-mount'));
    expect(legendRules).toHaveLength(1);
    expect(legendRules[0]).toContain('.map-stage:not(.show-scale) .legend-bar-mount');
  });

  it('has no favorites bar or location button on the map', () => {
    expect(indexHtml).not.toContain('favorites-bar');
    expect(indexHtml).not.toContain('gps-locate-btn');
  });

  it('has no 3D button or separate compass on the map', () => {
    expect(indexHtml).not.toContain('map-3d-btn');
    expect(indexHtml).not.toContain('map-compass-btn');
  });
});
