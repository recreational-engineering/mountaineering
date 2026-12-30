import { describe, expect, it } from 'vitest';
import indexHtml from '../../index.html?raw';
import mainTs from '../main?raw';
import { preventPageZoom } from '../platform/page-zoom';
import tokensCss from '../styles/tokens.css?raw';

describe('page zoom on touch screens', () => {
  it('cancels Safari pinch gestures and leaves touches to the map', () => {
    const target = new EventTarget();
    preventPageZoom([target]);
    const cancelled = (type: string) => !target.dispatchEvent(new Event(type, { cancelable: true }));

    expect(cancelled('gesturestart')).toBe(true);
    expect(cancelled('gesturechange')).toBe(true);
    expect(cancelled('touchstart')).toBe(false);
    expect(cancelled('touchmove')).toBe(false);
  });

  it('puts no gesture listener on anything that scrolls, which would stall scrolling in Safari', () => {
    // The panels, the layer card and the search list are outside these two
    expect(mainTs.match(/preventPageZoom\(.*\)/g)).toEqual(['preventPageZoom([mapEl, bottomMount])']);
  });

  it('allows scrolling but no pinch or double-tap zoom on the page', () => {
    expect(tokensCss).toMatch(/html,\s*body\s*{[^}]*touch-action: pan-x pan-y;/);
  });

  it('keeps the page at scale 1 when a field gets focus', () => {
    expect(indexHtml).toMatch(/name="viewport" content="[^"]*maximum-scale=1\.0, user-scalable=no/);
  });
});
