import { noteSliderMove } from './slider-activity';

/** A finger that lands this close to the handle takes hold of it instead of moving it at once. */
const TOUCH_GRAB_PX = 22;
const MOUSE_GRAB_PX = 4;
/** A tap this close to the centre of the handle counts as on it. */
const TAP_ON_HANDLE_PX = 14;
/** Sideways movement that tells a drag from the start of scrolling. */
const DRAG_START_PX = 4;

export interface SliderScale {
  /** Left edge of the slider on the page. */
  left: number;
  width: number;
  /** The centre of the handle stays half of this away from both ends. */
  thumbWidth: number;
  min: number;
  max: number;
  /** Null moves freely. */
  step: number | null;
}

const travelOf = (s: SliderScale) => Math.max(1, s.width - s.thumbWidth);

export function valueAt(x: number, s: SliderScale): number {
  const share = Math.max(0, Math.min(1, (x - s.left - s.thumbWidth / 2) / travelOf(s)));
  const value = s.min + share * (s.max - s.min);
  return s.step === null ? value : Math.min(s.max, s.min + Math.round((value - s.min) / s.step) * s.step);
}

export function thumbCenter(value: number, s: SliderScale): number {
  return s.left + s.thumbWidth / 2 + ((value - s.min) / (s.max - s.min || 1)) * travelOf(s);
}

function scaleOf(input: HTMLInputElement): SliderScale {
  const { left, width } = input.getBoundingClientRect();
  return {
    left,
    width,
    thumbWidth: parseFloat(getComputedStyle(input).getPropertyValue('--thumb-w')) || 0,
    min: Number(input.min),
    max: Number(input.max),
    step: input.step === 'any' ? null : Number(input.step) || 1,
  };
}

/**
 * Lets the whole of `hitArea` move the range input inside it. Safari on iOS only drags a range input
 * by its handle, which is too small for a finger. The input itself ignores the pointer (see
 * `.slider-hit`) but still serves keyboards and screen readers. It gets the usual `input` and
 * `change` events.
 *
 * With `scrolls`, the slider lies in a scrolling panel: it waits for a sideways movement or a tap, so
 * that scrolling past it changes nothing.
 *
 * Two inputs make a range, the lower one first. The nearer handle moves. Handles that one finger
 * covers together are told apart by the direction: they move away from each other.
 */
export function attachTouchSlider(
  hitArea: HTMLElement,
  inputs: HTMLInputElement | [HTMLInputElement, HTMLInputElement],
  { scrolls = false }: { scrolls?: boolean } = {}
): void {
  const [low, high] = Array.isArray(inputs) ? inputs : [inputs, null];
  let input = low;
  let drag: { id: number; startX: number; offset: number; scale: SliderScale; active: boolean; isShared: boolean } | null = null;

  const moveTo = (x: number, scale: SliderScale) => {
    noteSliderMove();
    const before = input.value;
    input.value = String(valueAt(x, scale));
    if (input.value !== before) input.dispatchEvent(new Event('input', { bubbles: true }));
  };

  hitArea.addEventListener('pointerdown', (e) => {
    if (drag || e.button !== 0 || low.disabled) return;
    // Keeps the browser from selecting text and from taking the focus away again
    e.preventDefault();
    const isMouse = e.pointerType === 'mouse';
    const scale = scaleOf(low);
    let isShared = false;
    if (high) {
      const [a, b] = [low, high].map((el) => thumbCenter(Number(el.value), scale));
      input = e.clientX > (a + b) / 2 ? high : low;
      isShared = !isMouse && b - a < TOUCH_GRAB_PX && e.clientX > a - TOUCH_GRAB_PX && e.clientX < b + TOUCH_GRAB_PX;
    }
    if (isMouse) input.focus({ preventScroll: true });
    try {
      hitArea.setPointerCapture(e.pointerId);
    } catch {
      // The pointer is already gone, its end event follows
    }
    const distance = e.clientX - thumbCenter(Number(input.value), scale);
    const grabs = Math.abs(distance) <= (isMouse ? MOUSE_GRAB_PX : TOUCH_GRAB_PX);
    drag = {
      id: e.pointerId,
      startX: e.clientX,
      offset: grabs ? distance : 0,
      scale,
      active: false,
      isShared,
    };
    if (!grabs && (isMouse || !scrolls)) {
      drag.active = true;
      moveTo(e.clientX, scale);
    }
  });
  hitArea.addEventListener('mousedown', (e) => e.preventDefault());

  hitArea.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (!drag.active) {
      const threshold = e.pointerType === 'mouse' ? 1 : DRAG_START_PX;
      if (Math.abs(e.clientX - drag.startX) < threshold) return;
      drag.active = true;
      if (drag.isShared && high) {
        input = e.clientX > drag.startX ? high : low;
        drag.offset = drag.startX - thumbCenter(Number(input.value), drag.scale);
      }
    }
    moveTo(e.clientX - drag.offset, drag.scale);
  });

  const end = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    const { active, scale } = drag;
    drag = null;
    // A tap next to the handle leads there. A press on the handle itself changes nothing.
    const isTap = !active && e.type === 'pointerup';
    const beside = Math.abs(e.clientX - thumbCenter(Number(input.value), scale)) > TAP_ON_HANDLE_PX;
    if (isTap && beside) moveTo(e.clientX, scale);
    if (active || (isTap && beside)) input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  hitArea.addEventListener('pointerup', end);
  hitArea.addEventListener('pointercancel', end);
  hitArea.addEventListener('lostpointercapture', end);
}
