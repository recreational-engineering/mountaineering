import { describe, expect, it } from 'vitest';
import indexHtml from '../../index.html?raw';
import mainTs from '../main?raw';
import { preventPageZoom } from '../platform/page-zoom';
import tokensCss from '../styles/tokens.css?raw';

describe('page zoom on touch screens', () => {
  const cancelled = (type: string, fingers?: number, scale = 1) => {
    const page = new EventTarget();
    preventPageZoom(page, () => scale);
    const event = new Event(type, { cancelable: true });
    if (fingers !== undefined) Object.assign(event, { touches: { length: fingers } });
    return !page.dispatchEvent(event);
  };

  it('cancels every pinch, also when the second finger lands later or during a scroll', () => {
    expect(cancelled('touchstart', 2)).toBe(true);
    expect(cancelled('touchmove', 2)).toBe(true);
    expect(cancelled('gesturestart')).toBe(true);
    expect(cancelled('gesturechange')).toBe(true);
  });

  it('leaves a single finger alone, so panels scroll', () => {
    expect(cancelled('touchstart', 1)).toBe(false);
    expect(cancelled('touchmove', 1)).toBe(false);
  });

  it('lets a pinch undo a zoom that Safari restored', () => {
    expect(cancelled('touchstart', 2, 2.5)).toBe(false);
    expect(cancelled('gesturestart', undefined, 2.5)).toBe(false);
  });

  it('covers the whole page, not only the bars and the map', () => {
    expect(mainTs).toContain('preventPageZoom(document,');
  });

  it('allows scrolling but no pinch or double-tap zoom on the page', () => {
    expect(tokensCss).toMatch(/html,\s*body\s*{[^}]*touch-action: pan-x pan-y;/);
  });

  it('keeps the page at scale 1 when a field gets focus', () => {
    expect(indexHtml).toMatch(/name="viewport" content="[^"]*maximum-scale=1\.0, user-scalable=no/);
  });
});
