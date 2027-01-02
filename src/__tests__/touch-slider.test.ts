import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerId, LayerState } from '../types';
import componentsCss from '../styles/components.css?raw';
import { LayerCard } from '../ui/layer-card';
import { ResultPacer } from '../ui/result-pacer';
import { noteSliderMove, SLIDER_REST_MS, untilSlidersRest, whenSlidersRest } from '../ui/slider-activity';
import { attachTouchSlider, thumbCenter, valueAt, type SliderScale } from '../ui/touch-slider';

const FRAME_MS = 16;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, FRAME_MS));
  vi.advanceTimersByTime(10_000); // Far from the movements of the test before
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** A slider 214 px wide with a 14 px handle, so the handle travels 200 px from x = 107. */
function setup(options: { scrolls?: boolean; step?: string; thumb?: number } = {}) {
  const thumb = options.thumb ?? 14;
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => `${thumb}px` }));
  const input = Object.assign(new EventTarget(), {
    value: '50',
    min: '0',
    max: '100',
    step: options.step ?? '1',
    disabled: false,
    focus: () => {},
    getBoundingClientRect: () => ({ left: 100, width: 214 }),
  });
  const hitArea = Object.assign(new EventTarget(), { setPointerCapture: () => {} });
  attachTouchSlider(hitArea as unknown as HTMLElement, input as unknown as HTMLInputElement, options);
  const log: string[] = [];
  input.addEventListener('input', () => log.push(`input ${input.value}`));
  input.addEventListener('change', () => log.push(`change ${input.value}`));
  const send = (type: string, clientX: number, more: object = {}) =>
    hitArea.dispatchEvent(
      Object.assign(new Event(type, { cancelable: true }), {
        clientX,
        pointerId: 1,
        pointerType: 'touch',
        button: 0,
        ...more,
      })
    );
  return { input, log, send };
}

/** A range 200 px wide from x = 100, without a handle width, so that x - 100 is twice the value. */
function setupRange(from: string, to: string) {
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '0px' }));
  const inputs = [from, to].map((value) =>
    Object.assign(new EventTarget(), {
      value,
      min: '0',
      max: '100',
      step: '1',
      disabled: false,
      focus: () => {},
      getBoundingClientRect: () => ({ left: 100, width: 200 }),
    })
  );
  const hitArea = Object.assign(new EventTarget(), { setPointerCapture: () => {} });
  attachTouchSlider(hitArea as unknown as HTMLElement, inputs as unknown as [HTMLInputElement, HTMLInputElement], { scrolls: true });
  return (startX: number, endX: number) => {
    for (const [type, clientX] of [['pointerdown', startX], ['pointermove', endX], ['pointerup', endX]] as const) {
      hitArea.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { clientX, pointerId: 1, pointerType: 'touch', button: 0 }));
    }
    return inputs.map((input) => input.value);
  };
}

describe('dragging a range with two handles', () => {
  it('moves the nearer handle and leaves the other one', () => {
    const drag = setupRange('20', '80');
    expect(drag(140, 160)).toEqual(['30', '80']);
    expect(drag(260, 240)).toEqual(['30', '70']);
    expect(drag(120, 120)).toEqual(['10', '70']);
  });

  it('opens handles that lie under one finger in the direction of the drag', () => {
    expect(setupRange('50', '51')(203, 183)).toEqual(['40', '51']);
    expect(setupRange('50', '51')(199, 219)).toEqual(['50', '61']);
    expect(setupRange('99', '100')(300, 260)).toEqual(['79', '100']);
  });
});

describe('dragging a slider with a finger', () => {
  it('places the handle and the value consistently', () => {
    const scale: SliderScale = { left: 100, width: 214, thumbWidth: 14, min: 0, max: 23, step: null };
    for (const v of [0, 7.25, 23]) expect(valueAt(thumbCenter(v, scale), scale)).toBeCloseTo(v);
    expect(valueAt(0, scale)).toBe(0);
    expect(valueAt(999, scale)).toBe(23);
    expect(valueAt(212, { ...scale, step: 1 }) % 1).toBe(0);
  });

  it('takes hold of the handle beside it without a jump and follows the finger', () => {
    const { log, send } = setup();
    send('pointerdown', 225); // 18 px beside the handle at 207
    expect(log).toEqual([]);
    send('pointermove', 245);
    send('pointermove', 265);
    send('pointerup', 265);
    expect(log).toEqual(['input 60', 'input 70', 'change 70']);
  });

  it('gives a thin handle the same room for the finger', () => {
    const { log, send } = setup({ thumb: 4 });
    send('pointerdown', 227); // 20 px beside the handle at 207
    send('pointermove', 248);
    send('pointerup', 248);
    expect(log).toEqual(['input 60', 'change 60']);
    log.length = 0;
    send('pointerdown', 238); // 10 px beside it: a tap there changes nothing
    send('pointerup', 238);
    expect(log).toEqual([]);
  });

  it('goes to the finger at once far from the handle', () => {
    const { log, send } = setup();
    send('pointerdown', 127);
    expect(log).toEqual(['input 10']);
    send('pointermove', 147);
    send('pointerup', 147);
    expect(log).toEqual(['input 10', 'input 20', 'change 20']);
  });

  it('changes nothing in a panel when the finger scrolls past, but reacts to a tap and a drag', () => {
    const { log, send } = setup({ scrolls: true });
    send('pointerdown', 127);
    send('pointermove', 129);
    send('pointercancel', 129);
    expect(log).toEqual([]);
    send('pointerdown', 127);
    send('pointerup', 127);
    expect(log.splice(0)).toEqual(['input 10', 'change 10']);
    send('pointerdown', 187);
    send('pointermove', 207);
    send('pointerup', 207);
    expect(log).toEqual(['input 50', 'change 50']);
  });

  it('ignores a second finger and always ends the drag', () => {
    const { log, send } = setup();
    send('pointerdown', 127);
    send('pointerdown', 307, { pointerId: 2 });
    send('pointermove', 307, { pointerId: 2 });
    send('pointerup', 307, { pointerId: 2 });
    expect(log).toEqual(['input 10']);
    send('pointercancel', 127);
    expect(log).toEqual(['input 10', 'change 10']);
    send('pointermove', 207);
    expect(log.length).toBe(2);
  });

  it('has a finger-sized area for touch and lets the panel scroll', () => {
    expect(componentsCss).toMatch(/\.slider-hit \{[^}]*touch-action: none;/);
    expect(componentsCss).toMatch(/\.slider-hit\.in-panel \{\s*touch-action: pan-y;/);
    expect(componentsCss).toMatch(/\.slider-hit input\[type='range'\] \{[^}]*pointer-events: none;/);
    expect(componentsCss).toMatch(/any-pointer: coarse[\s\S]*?\.slider-hit\.in-panel \{\s*height: 44px;/);
    expect(componentsCss).toMatch(/\.time-slider-wrap \.slider-hit \{\s*align-self: stretch;/);
  });
});

describe('results behind a slider', () => {
  /** Moves the slider every 16 ms for a second. Every result blocks for `costMs`. */
  const drag = (costMs: number) => {
    let state = 0;
    const shown: number[] = [];
    const pacer = new ResultPacer(() => {
      shown.push(state);
      blockedMs += costMs;
    });
    const realNow = performance.now.bind(performance);
    let blockedMs = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => realNow() + blockedMs);
    for (let i = 1; i <= 60; i++) {
      state = i;
      noteSliderMove();
      pacer.request();
      vi.advanceTimersByTime(FRAME_MS);
    }
    const whileMoving = shown.length;
    vi.advanceTimersByTime(1000);
    vi.restoreAllMocks();
    return { whileMoving, last: shown.at(-1) };
  };

  it('follow every movement when they are fast', () => {
    const { whileMoving, last } = drag(0);
    expect(whileMoving).toBeGreaterThan(25);
    expect(last).toBe(60);
    expect(drag(12).whileMoving).toBe(whileMoving);
  });

  it('come less often when they take longer, and wait for the slider to rest when slow', () => {
    const medium = drag(50);
    expect(medium.whileMoving).toBeGreaterThan(2);
    expect(medium.whileMoving).toBeLessThan(15);
    expect(medium.last).toBe(60);
    const slow = drag(500);
    expect(slow.whileMoving).toBe(1);
    expect(slow.last).toBe(60);
  });

  it('hold back map work until the slider rests', async () => {
    const order: string[] = [];
    noteSliderMove();
    whenSlidersRest(() => order.push('refresh'), 10);
    void untilSlidersRest().then(() => order.push('tile'));
    const cancelled = whenSlidersRest(() => order.push('never'));
    cancelled();
    await vi.advanceTimersByTimeAsync(SLIDER_REST_MS - 20);
    expect(order).toEqual([]);
    await vi.advanceTimersByTimeAsync(SLIDER_REST_MS);
    expect(order.sort()).toEqual(['refresh', 'tile']);
  });
});

describe('layer card', () => {
  it('keeps its controls while data loads, so a drag goes on, and shows a toggle before the map', () => {
    const elements = new Map<string, any>();
    let builds = 0;
    let markup = '';
    const container = {
      set innerHTML(html: string) {
        markup = html;
        builds++;
        elements.clear();
      },
      querySelector: (selector: string) => {
        if (!elements.has(selector)) {
          const classes = new Set<string>();
          elements.set(
            selector,
            Object.assign(new EventTarget(), {
              value: '',
              textContent: '',
              checked: false,
              classes,
              style: {},
              classList: {
                toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)),
              },
            })
          );
        }
        return elements.get(selector);
      },
    };
    const ids: LayerId[] = ['sun', 'cloud', 'wind', 'temp', 'precip', 'avalanche-detail', 'avalanche-official', 'slope', 'snow-height', 'snow-quality', 'new-snow-24', 'new-snow-72', 'zones', 'satellite-snow'];
    const layers = Object.fromEntries(
      ids.map((id) => [id, { visible: false, status: 'loading' }])
    ) as Record<LayerId, LayerState>;
    const onToggleLayer = vi.fn();
    const onChangeOpacity = vi.fn();
    const card = new LayerCard(container as unknown as HTMLElement, false, 0.7, true, {
      onChangeBasemap: vi.fn(),
      onToggleLayer,
      onChangeOpacity,
      onToggleScale: vi.fn(),
      onToggleLocation: vi.fn(),
      onResetNorth: vi.fn(),
    });
    card.sync('winter', 'topo', layers);
    container.querySelector('#layer-card-toggle').dispatchEvent(new Event('click'));
    expect(builds).toBe(2);

    expect(markup.match(/type="range"/g)).toHaveLength(1);
    const slider = container.querySelector('#layer-opacity');
    slider.value = '80';
    slider.dispatchEvent(new Event('input'));
    expect(onChangeOpacity).toHaveBeenCalledWith(0.8);
    layers.temp.status = 'live';
    card.sync('winter', 'satellite', layers);
    expect(builds).toBe(2);
    expect(container.querySelector('#layer-opacity')).toBe(slider);
    expect(slider.value).toBe('80');
    expect(markup).not.toContain('layer-status');
    for (const id of ids) expect(markup).toContain(`id="layer-info-${id}"`);

    const toggle = container.querySelector('#layer-toggle-wind');
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    expect(container.querySelector('#layer-item-wind').classes.has('active')).toBe(true);
    expect(onToggleLayer).not.toHaveBeenCalled();
    vi.advanceTimersByTime(FRAME_MS + 1);
    expect(onToggleLayer).toHaveBeenCalledWith('wind', true);

    const other = container.querySelector('#layer-toggle-slope');
    other.checked = true;
    other.dispatchEvent(new Event('change'));
    expect(toggle.checked).toBe(false);
    expect(ids.filter((id) => layers[id].visible)).toEqual(['slope']);
    expect(builds).toBe(2);

    card.setNewSnow(false);
    card.sync('winter', 'satellite', layers);
    expect(markup).not.toContain('new-snow');
    expect(markup.match(/id="layer-item-[a-z0-9-]+/g)!.map((m) => m.slice(15))).toEqual([
      'cloud', 'wind', 'temp', 'precip',
      'avalanche-detail', 'avalanche-official', 'snow-height', 'snow-quality', 'satellite-snow',
      'zones', 'slope', 'sun',
    ]);
    card.sync('summer', 'satellite', layers);
    expect(markup).toContain('>Terrain<');
    expect(markup).not.toContain('layer-item-slope');
  });
});
